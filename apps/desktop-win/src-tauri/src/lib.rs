//! Guardko Corner Companion (Tauri v2).
//! Single expandable window: 184x184 fox docked bottom-right, expands to
//! 380x560 drawer. Rust owns: window placement, global shortcuts
//! (Ctrl+Space, Ctrl+Alt+Esc), tray, settings file. JS owns Brain sync/UI.
//! The Brain token lives only in the app-data settings file (per-user
//! Windows profile ACLs); it is never logged or sent anywhere except
//! as the Bearer header to the configured Brain URL by the frontend.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
mod pc;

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
    /// Step 4 mode: "isolated" (default) or "full_pc" (explicit opt-in).
    #[serde(default = "default_pc_mode")]
    pc_mode: String,
    /// Step 6 wizard non-secret choices. Secrets never stored here:
    /// Credential Manager plan, session-only fallback.
    #[serde(default = "default_provider")]
    provider: String,
    /// Model picker: gemini-helium (default), Flash-Lite, or custom.
    #[serde(default = "default_model_choice")]
    model_choice: String,
    #[serde(default)]
    custom_model: String,
    #[serde(default)]
    wizard_done: bool,
    /// Talking mode: quiet wake-word listening for `assistant_name`,
    /// human-call conversation, then quiet again. Default off.
    #[serde(default)]
    talking_mode: bool,
    #[serde(default = "default_assistant_name")]
    assistant_name: String,
    /// Set by get_settings when the stored Brain URL fails validation,
    /// so the frontend opens Settings instead of connecting anywhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    settings_error: Option<String>,
    /// Legacy persisted collapsed top-left (logical px). Read-only
    /// migration source for the anchor below; no longer written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window_y: Option<f64>,
    /// Persisted bottom-right anchor (logical px) of the COLLAPSED
    /// window, restored clamped to the monitor work area. Only ever
    /// written from a collapsed, non-minimized window (see
    /// should_persist_anchor) so drawer geometry / minimized
    /// coordinates can never poison the restore position.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window_anchor_x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window_anchor_y: Option<f64>,
    /// Persisted drawer size (logical px) from the bottom resize grip.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    drawer_width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    drawer_height: Option<f64>,
}
fn default_pc_mode() -> String { "isolated".into() }
fn default_provider() -> String { "gemini".into() }
fn default_model_choice() -> String { "gemini-3.5-flash-lite".into() }
fn normalize_model_choice(raw: &str) -> String {
    match raw { "gemini-3.5-flash-lite" | "custom" => raw.into(),
        _ => default_model_choice() }
}
fn normalize_custom_model(raw: &str) -> String { raw.trim().chars().take(128).collect() }
fn valid_custom_model(raw: &str) -> bool {
    let m = normalize_custom_model(raw);
    !m.is_empty() && m.len() <= 128
        && m.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && m.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c))
}
/// Wizard provider allowlist; anything else normalizes to Gemini.
fn normalize_provider(raw: &str) -> String {
    match raw { "gemini" | "claude" | "openai" | "groq" | "deepseek" => raw.into(),
        _ => default_provider() }
}
fn default_assistant_name() -> String { "Guardko".into() }
/// Wake name: trimmed, single-spaced, capped; empty -> Guardko.
fn normalize_assistant_name(raw: &str) -> String {
    let name: String = raw.split_whitespace().collect::<Vec<_>>().join(" ")
        .chars().take(32).collect();
    if name.is_empty() { default_assistant_name() } else { name }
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
            pc_mode: default_pc_mode(),
            provider: default_provider(),
            model_choice: default_model_choice(),
            custom_model: String::new(),
            wizard_done: false,
            talking_mode: false,
            assistant_name: default_assistant_name(),
            settings_error: None,
            window_x: None,
            window_y: None,
            window_anchor_x: None,
            window_anchor_y: None,
            drawer_width: None,
            drawer_height: None,
        }
    }
}

impl Settings {
    /// Bottom-right anchor, migrating the legacy collapsed top-left
    /// (160x160 fox) when no anchor has been written yet.
    fn anchor(&self) -> Option<(f64, f64)> {
        self.window_anchor_x
            .zip(self.window_anchor_y)
            .or_else(|| self.window_x.zip(self.window_y).map(|(x, y)| (x + 160.0, y + 160.0)))
    }
}

/// One shared mutex for ALL settings.json access (get/save/position
/// flush/dock read): the debounced position writer and save_settings
/// can never interleave read-modify-write and clobber each other
/// (they also share the same .tmp path, so this is load-bearing).
static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

fn lock_settings() -> std::sync::MutexGuard<'static, ()> {
    SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// True while the drawer is open; anchor persistence is collapsed-only.
static DRAWER_MODE: AtomicBool = AtomicBool::new(false);

/// Anchor persistence gate: only a collapsed, non-minimized window may
/// write the restore anchor. Drawer moves and minimized coordinates
/// (Windows reports e.g. -32000,-32000) are ignored.
fn should_persist_anchor(drawer: bool, minimized: bool) -> bool {
    !drawer && !minimized
}

/// Bottom-right anchor from a window top-left + size (logical px).
/// Drawer resize bounds, mirrored in logic/drag.mjs + tauri.conf.
fn clamp_drawer_size(w: f64, h: f64) -> (f64, f64) {
    let w = if w.is_finite() { w } else { 380.0 };
    let h = if h.is_finite() { h } else { 560.0 };
    (w.clamp(320.0, 560.0), h.clamp(420.0, 920.0))
}

fn anchor_from(pos: (f64, f64), size: (f64, f64)) -> (f64, f64) {
    (pos.0 + size.0, pos.1 + size.1)
}

/// Debounce window for position writes: a drag fires dozens of Moved
/// events; settings.json is written once, this long after the last.
const POSITION_DEBOUNCE: Duration = Duration::from_millis(400);

struct PendingAnchor {
    anchor: (f64, f64),
    updated: Instant,
}
static PENDING_ANCHOR: Mutex<Option<PendingAnchor>> = Mutex::new(None);
static ANCHOR_WORKER: AtomicBool = AtomicBool::new(false);

fn pending_ready(updated: Instant, now: Instant) -> bool {
    now.duration_since(updated) >= POSITION_DEBOUNCE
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


fn parse_env_token(raw: &str) -> Option<String> {
    for line in raw.lines() {
        let line = line.trim().trim_start_matches("export ").trim();
        if let Some(v) = line.strip_prefix("BRAIN_API_TOKEN=") {
            let t = v.trim().trim_matches('"').trim_matches('\'').trim();
            if t.len() >= 16 && !t.contains(char::is_whitespace) { return Some(t.into()); }
        }
    }
    None
}
fn discover_local_brain_token() -> Option<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(home) = std::env::var("GUARDKO_HOME") { candidates.push(PathBuf::from(home).join(".env")); }
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent().map(|p| p.to_path_buf());
        for _ in 0..8 { if let Some(d) = dir { candidates.push(d.join(".env")); dir = d.parent().map(|p| p.to_path_buf()); } }
    }
    candidates.push(PathBuf::from(r"D:\guardko\.env"));
    if let Ok(profile) = std::env::var("USERPROFILE") {
        candidates.push(PathBuf::from(&profile).join("guardko").join(".env"));
        candidates.push(PathBuf::from(profile).join("Documents").join("guardko").join(".env"));
    }
    candidates.into_iter().find_map(|p| fs::read_to_string(p).ok().and_then(|r| parse_env_token(&r)))
}

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    let Ok(path) = settings_path(&app) else {
        return Settings::default();
    };
    let _guard = lock_settings();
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
    if !["isolated", "full_pc"].contains(&settings.pc_mode.as_str()) {
        settings.pc_mode = default_pc_mode();
    }
    settings.provider = normalize_provider(&settings.provider);
    settings.model_choice = normalize_model_choice(&settings.model_choice);
    settings.custom_model = normalize_custom_model(&settings.custom_model);
    settings.assistant_name = normalize_assistant_name(&settings.assistant_name);
    // Auto local token: loopback Brain + local .env, no paste needed.
    if settings.settings_error.is_none() && validate_brain_url(&settings.brain_url).map(|u| u.contains("127.0.0.1") || u.contains("localhost")).unwrap_or(false) {
        if let Some(token) = discover_local_brain_token() { settings.brain_token = token; }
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
    if !["isolated", "full_pc"].contains(&settings.pc_mode.as_str()) {
        return Err("pc mode must be isolated or full_pc".into());
    }
    if normalize_provider(&settings.provider) != settings.provider {
        return Err("provider must be gemini, claude, openai, groq, or deepseek".into());
    }
    if normalize_model_choice(&settings.model_choice) != settings.model_choice {
        return Err("model must be gemini-3.5-flash-lite or custom".into());
    }
    settings.custom_model = normalize_custom_model(&settings.custom_model);
    if settings.model_choice == "custom" && !valid_custom_model(&settings.custom_model) {
        return Err("custom model must be a plain model id".into());
    }
    settings.assistant_name = normalize_assistant_name(&settings.assistant_name);
    // Token is automatic for a local Brain: never user-entered, and a
    // stale/empty value from the UI must not clobber the discovered one.
    if settings.brain_url.contains("127.0.0.1") || settings.brain_url.contains("localhost") {
        if let Some(token) = discover_local_brain_token() { settings.brain_token = token; }
    }
    settings.settings_error = None;
    let path = settings_path(&app)?;
    // Shared settings mutex: hold across the whole read-modify-write so
    // the debounced anchor flush cannot clobber (or be clobbered by)
    // this save. A pending debounced anchor is newer than the anchor
    // in this payload, so it wins when present.
    let _guard = lock_settings();
    if settings.window_anchor_x.is_none() || settings.window_anchor_y.is_none() {
        if let Some(old) = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        {
            if let Some((ax, ay)) = old.anchor() {
                settings.window_anchor_x = settings.window_anchor_x.or(Some(ax));
                settings.window_anchor_y = settings.window_anchor_y.or(Some(ay));
            }
        }
    }
    if let Some(pending) = PENDING_ANCHOR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        settings.window_anchor_x = Some(pending.anchor.0);
        settings.window_anchor_y = Some(pending.anchor.1);
    }
    // Drawer size is owned by resize_drawer; a settings save must not
    // clobber it, and any supplied value is clamped to bounds.
    if settings.drawer_width.is_none() || settings.drawer_height.is_none() {
        if let Some(old) = fs::read_to_string(&path).ok()
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        {
            settings.drawer_width = settings.drawer_width.or(old.drawer_width);
            settings.drawer_height = settings.drawer_height.or(old.drawer_height);
        }
    }
    if let (Some(w), Some(h)) = (settings.drawer_width, settings.drawer_height) {
        let (w, h) = clamp_drawer_size(w, h);
        settings.drawer_width = Some(w); settings.drawer_height = Some(h);
    }
    settings.window_x = None;
    settings.window_y = None;
    let tmp = path.with_extension("json.tmp");
    let raw = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(&tmp, raw).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Write the anchor into settings.json under the shared settings mutex.
fn write_anchor(app: &AppHandle, anchor: (f64, f64)) {
    let Ok(path) = settings_path(app) else { return };
    let _guard = lock_settings();
    let mut settings: Settings = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    if settings.anchor() == Some(anchor) {
        return;
    }
    settings.window_anchor_x = Some(anchor.0);
    settings.window_anchor_y = Some(anchor.1);
    // Drawer size is owned by resize_drawer; a settings save must not
    // clobber it, and any supplied value is clamped to bounds.
    if settings.drawer_width.is_none() || settings.drawer_height.is_none() {
        if let Some(old) = fs::read_to_string(&path).ok()
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
        {
            settings.drawer_width = settings.drawer_width.or(old.drawer_width);
            settings.drawer_height = settings.drawer_height.or(old.drawer_height);
        }
    }
    if let (Some(w), Some(h)) = (settings.drawer_width, settings.drawer_height) {
        let (w, h) = clamp_drawer_size(w, h);
        settings.drawer_width = Some(w); settings.drawer_height = Some(h);
    }
    settings.window_x = None;
    settings.window_y = None;
    settings.assistant_name = normalize_assistant_name(&settings.assistant_name);
    // Token is automatic for a local Brain: never user-entered, and a
    // stale/empty value from the UI must not clobber the discovered one.
    if settings.brain_url.contains("127.0.0.1") || settings.brain_url.contains("localhost") {
        if let Some(token) = discover_local_brain_token() { settings.brain_token = token; }
    }
    settings.settings_error = None;
    if let Ok(raw) = serde_json::to_string_pretty(&settings) {
        let tmp = path.with_extension("json.tmp");
        if fs::write(&tmp, raw).is_ok() {
            let _ = fs::rename(&tmp, &path);
        }
    }
}

/// Schedule a debounced anchor write (400ms after the last move).
/// A single worker thread coalesces the Moved-event storm of a drag
/// into one settings.json write.
fn schedule_anchor_persist(app: AppHandle, anchor: (f64, f64)) {
    {
        let mut pending = PENDING_ANCHOR.lock().unwrap_or_else(|e| e.into_inner());
        *pending = Some(PendingAnchor {
            anchor,
            updated: Instant::now(),
        });
    }
    if ANCHOR_WORKER.swap(true, Ordering::SeqCst) {
        return; // worker already running; it will see the new pending
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(50));
        let ready = {
            let mut pending = PENDING_ANCHOR.lock().unwrap_or_else(|e| e.into_inner());
            match pending.as_ref() {
                None => {
                    // Clear the flag while holding the pending lock so
                    // a concurrent schedule either lands before this
                    // check (worker sees it) or after (it spawns a
                    // fresh worker) — never in between and lost.
                    ANCHOR_WORKER.store(false, Ordering::SeqCst);
                    return;
                }
                Some(p) if pending_ready(p.updated, Instant::now()) => pending.take(),
                Some(_) => None,
            }
        };
        if let Some(p) = ready {
            write_anchor(&app, p.anchor);
        }
    });
}

/// Flush any pending debounced anchor immediately (window close /
/// tray quit), so the last drag position survives shutdown.
fn flush_anchor_persist(app: &AppHandle) {
    let pending = PENDING_ANCHOR
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    if let Some(p) = pending {
        write_anchor(app, p.anchor);
    }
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
    let (mut w, mut h): (f64, f64) = if drawer {
        // User-resized drawer size persists; default 380x560.
        let _guard = lock_settings();
        settings_path(window.app_handle())
            .ok()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
            .map(|s| clamp_drawer_size(s.drawer_width.unwrap_or(380.0), s.drawer_height.unwrap_or(560.0)))
            .unwrap_or((380.0, 560.0))
    } else { (184.0, 184.0) };
    if let Some(m) = &monitor {
        let scale = m.scale_factor();
        let size = m.size().to_logical::<f64>(scale);
        w = w.min((size.width - 24.0).max(184.0));
        h = h.min((size.height - 80.0).max(184.0));
    }
    // Current bottom-right anchor (logical), if readable.
    let saved = if corner {
        // Persisted bottom-right anchor (collapsed-only writes);
        // read under the shared settings mutex.
        let _guard = lock_settings();
        settings_path(window.app_handle())
            .ok()
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|raw| serde_json::from_str::<Settings>(&raw).ok())
            .and_then(|s| s.anchor())
    } else {
        None
    };
    let anchor = if corner { saved } else { window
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
    // Set before dock() moves the window, so the Moved events dock()
    // itself fires are gated by the NEW mode (expanding never writes
    // the anchor; collapsing writes the restored bottom-right).
    DRAWER_MODE.store(drawer, Ordering::SeqCst);
    dock(&window, drawer, false);
    let _ = window.set_focus();
    Ok(())
}

/// Bottom-grip resize: grow/shrink the drawer keeping its bottom-right
/// corner anchored (dragging down makes chat taller, never off-screen).
/// `persist` is set on pointer-up so the size survives restarts without
/// writing settings.json on every pointermove.
#[tauri::command]
fn resize_drawer(app: AppHandle, width: f64, height: f64, persist: bool) -> Result<(), String> {
    if !DRAWER_MODE.load(Ordering::SeqCst) { return Ok(()); }
    let window = app.get_webview_window("main").ok_or("main window missing")?;
    let (mut w, mut h) = clamp_drawer_size(width, height);
    if let Ok(Some(m)) = window.primary_monitor() {
        let size = m.size().to_logical::<f64>(m.scale_factor());
        w = w.min((size.width - 24.0).max(320.0));
        h = h.min((size.height - 80.0).max(420.0));
    }
    let anchor = window.outer_position().ok()
        .zip(window.outer_size().ok()).zip(window.scale_factor().ok())
        .map(|((pos, size), scale)| {
            let pos = pos.to_logical::<f64>(scale);
            let size = size.to_logical::<f64>(scale);
            (pos.x + size.width, pos.y + size.height)
        });
    let _ = window.set_size(LogicalSize::new(w, h));
    if let Some((right, bottom)) = anchor {
        let _ = window.set_position(LogicalPosition::new(right - w, bottom - h));
    }
    if persist {
        if let Ok(path) = settings_path(&app) {
            let _guard = lock_settings();
            let mut settings: Settings = fs::read_to_string(&path).ok()
                .and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
            settings.drawer_width = Some(w);
            settings.drawer_height = Some(h);
            if let Ok(raw) = serde_json::to_string_pretty(&settings) {
                let _ = fs::write(&path, raw);
            }
        }
    }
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
            resize_drawer,
            shortcut_errors,
            pc::pc_execute,
            pc::pc_stop,
            pc::pc_resume,
            pc::pc_cursor
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            if let Some(window) = handle.get_webview_window("main") {
                dock(&window, false, true);
                let win = window.clone();
                window.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(pos) => {
                        // Persist ONLY the bottom-right anchor, ONLY
                        // from a collapsed, non-minimized window, and
                        // debounced (400ms) under the shared settings
                        // mutex — drawer drags and minimized
                        // coordinates never poison the restore spot.
                        let minimized = win.is_minimized().unwrap_or(false);
                        if !should_persist_anchor(DRAWER_MODE.load(Ordering::SeqCst), minimized) {
                            return;
                        }
                        let scale = win.scale_factor().unwrap_or(1.0);
                        let logical = pos.to_logical::<f64>(scale);
                        let size = win
                            .outer_size()
                            .map(|s| s.to_logical::<f64>(scale))
                            .unwrap_or(LogicalSize::new(184.0, 184.0));
                        let anchor = anchor_from((logical.x, logical.y), (size.width, size.height));
                        schedule_anchor_persist(win.app_handle().clone(), anchor);
                    }
                    tauri::WindowEvent::CloseRequested { .. }
                    | tauri::WindowEvent::Destroyed => {
                        flush_anchor_persist(win.app_handle());
                    }
                    _ => {}
                });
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
                    "quit" => {
                        flush_anchor_persist(app);
                        app.exit(0);
                    }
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
    use super::{
        anchor_from, emergency_stop_shortcut, pending_ready, should_persist_anchor, talk_shortcut,
        normalize_assistant_name, normalize_model_choice, normalize_provider,
        valid_custom_model, validate_brain_url,
        Settings, POSITION_DEBOUNCE,
    };
    use std::time::{Duration, Instant};
    use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

    #[test]
    fn settings_defaults_provider_and_wizard() {
        let d = Settings::default();
        assert_eq!(d.provider, "gemini"); assert!(!d.wizard_done);
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(old.provider, "gemini"); assert!(!old.wizard_done);
        assert_eq!(normalize_provider("groq"), "groq");
        assert_eq!(normalize_provider("ollama"), "gemini");
        assert_eq!(normalize_provider(""), "gemini");
        assert_eq!(d.model_choice, "gemini-3.5-flash-lite");
        assert_eq!(old.model_choice, "gemini-3.5-flash-lite");
        assert_eq!(normalize_model_choice("custom"), "custom");
        assert_eq!(normalize_model_choice("unknown"), "gemini-3.5-flash-lite");
        assert_eq!(normalize_model_choice("gemini-helium"), "gemini-3.5-flash-lite");
        assert_eq!(parse_env_token("BRAIN_API_TOKEN=\"abcdefghijklmnop\"").unwrap(), "abcdefghijklmnop");
        assert!(valid_custom_model("my-model"));
        assert!(!valid_custom_model("bad model!"));
    }
    #[test]
    fn settings_defaults_talking_mode_and_name() {
        let d = Settings::default();
        assert!(!d.talking_mode); assert_eq!(d.assistant_name, "Guardko");
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert!(!old.talking_mode); assert_eq!(old.assistant_name, "Guardko");
        assert_eq!(normalize_assistant_name("  Milo   Fox "), "Milo Fox");
        assert_eq!(normalize_assistant_name("   "), "Guardko");
        assert_eq!(normalize_assistant_name(&"x".repeat(50)).len(), 32);
    }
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
    fn anchor_persists_only_collapsed_non_minimized() {
        assert!(should_persist_anchor(false, false));
        assert!(!should_persist_anchor(true, false)); // drawer drag
        assert!(!should_persist_anchor(false, true)); // minimized coords
        assert!(!should_persist_anchor(true, true));
        assert_eq!(anchor_from((100.0, 200.0), (96.0, 96.0)), (196.0, 296.0));
    }

    #[test]
    fn anchor_migrates_legacy_top_left() {
        let mut s = Settings::default();
        assert_eq!(s.anchor(), None);
        s.window_x = Some(100.0);
        s.window_y = Some(200.0);
        assert_eq!(s.anchor(), Some((260.0, 360.0))); // +160 collapsed fox
        s.window_anchor_x = Some(500.0);
        s.window_anchor_y = Some(600.0);
        assert_eq!(s.anchor(), Some((500.0, 600.0))); // anchor wins
    }

    #[test]
    fn position_debounce_waits_full_window() {
        assert!(POSITION_DEBOUNCE >= Duration::from_millis(300));
        assert!(POSITION_DEBOUNCE <= Duration::from_millis(500));
        let t0 = Instant::now();
        assert!(!pending_ready(t0, t0));
        assert!(!pending_ready(t0, t0 + POSITION_DEBOUNCE - Duration::from_millis(1)));
        assert!(pending_ready(t0, t0 + POSITION_DEBOUNCE));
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
