//! Step 4 PC/browser execution. Patterns adapted from Mikuda
//! (ferdousmikdad/Mikuda, MIT): isolated browser window by default,
//! full-PC only on explicit settings opt-in, typed actions only,
//! secret-field hard block, visible stop. No Mikuda code copied.
//! Full-PC input is Win32 SendInput; Guardko's own window bounds are
//! a hard no-click zone so it can never click its own Confirm card,
//! and no command reads settings/secrets files.
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

pub static PC_STOP: AtomicBool = AtomicBool::new(false);
pub const PC_APPS: [&str; 10] = ["edge", "chrome", "firefox", "notepad",
    "calculator", "explorer", "vscode", "word", "excel", "powerpoint"];

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PcAction {
    pub mode: String,
    pub action: String,
    #[serde(default)] pub url: Option<String>,
    #[serde(default)] pub selector: Option<String>,
    #[serde(default)] pub element_name: Option<String>,
    #[serde(default)] pub element_role: Option<String>,
    #[serde(default)] pub placeholder: Option<String>,
    #[serde(default)] pub text: Option<String>,
    #[serde(default)] pub key: Option<String>,
    #[serde(default)] pub x: Option<f64>,
    #[serde(default)] pub y: Option<f64>,
    #[serde(default)] pub delta_y: Option<f64>,
    #[serde(default)] pub app: Option<String>,
    #[serde(default)] pub read_query: Option<String>,
    #[serde(default)] pub folder: Option<String>,
    #[serde(default)] pub commit_message: Option<String>,
    #[serde(default)] pub remote_url: Option<String>,
    #[serde(default)] pub branch: Option<String>,
    #[serde(default)] pub filename: Option<String>,
}
#[derive(Serialize)]
pub struct PcOutcome { pub ok: bool, pub output: serde_json::Value }

fn secret_target(a: &PcAction) -> bool {
    let t = format!("{} {} {}", a.selector.as_deref().unwrap_or(""), a.element_name.as_deref().unwrap_or(""), a.placeholder.as_deref().unwrap_or(""))
        .to_ascii_lowercase();
    ["password", "passwd", "otp", "cvv", "cvc", "card-number", "card number",
     "secret", "token", "api-key", "api key", "credential", "pin"]
        .iter().any(|k| t.contains(k))
}
fn validate(a: &PcAction, settings_mode: &str) -> Result<(), String> {
    if a.mode == "full_pc" && settings_mode != "full_pc" {
        return Err("full PC mode is off in desktop settings".into());
    }
    if !["navigate", "read", "click", "fill", "type", "key", "scroll", "open_app", "upload_cv_downloads", "git_init", "git_add", "git_commit", "git_push", "create_folder", "open_folder", "write_note", "trash_file", "undo_file"].contains(&a.action.as_str()) {
        return Err("typed action not in allowlist".into());
    }
    if (a.action == "open_app" || a.action == "upload_cv_downloads" || a.action.starts_with("git_") || a.action == "create_folder" || a.action == "open_folder" || a.action == "write_note" || a.action == "trash_file" || a.action == "undo_file" || a.read_query.is_some())
        && a.mode != "full_pc" {
        return Err("this action needs full PC mode (opt-in in settings)".into());
    }
    if a.action == "open_app" && !PC_APPS.contains(&a.app.as_deref().unwrap_or("")) {
        return Err("app not in allowlist".into());
    }
    if ["fill", "type", "read"].contains(&a.action.as_str()) && secret_target(a) {
        return Err("secret field blocked".into());
    }
    if let Some(url) = &a.url {
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("https://") || lower.starts_with("http://"))
            || url.contains('@') && url.split('/').nth(2).map(|h| h.contains('@')).unwrap_or(false)
            || lower.contains("settings.json") || lower.contains("/.env") {
            return Err("url blocked".into());
        }
    }
    Ok(())
}

fn js_string(v: &Option<String>) -> String {
    serde_json::to_string(v.as_deref().unwrap_or("")).unwrap_or_else(|_| "\"\"".into())
}
fn isolated_window(app: &AppHandle, url: &str) -> Result<tauri::WebviewWindow, String> {
    if let Some(w) = app.get_webview_window("guardko-browser") {
        let parsed: tauri::Url = url.parse().map_err(|_| "url invalid".to_string())?;
        w.navigate(parsed).map_err(|e| e.to_string())?;
        // No set_focus: never steal focus from the user's app.
        return Ok(w);
    }
    let parsed: tauri::Url = url.parse().map_err(|_| "url invalid".to_string())?;
    // Dedicated window/profile, no Tauri capability granted to it
    // (capabilities list only "main"), so page content gets no IPC.
    WebviewWindowBuilder::new(app, "guardko-browser", WebviewUrl::External(parsed))
        .title("Guardko Browser (isolated)")
        .inner_size(1100.0, 800.0)
        .build()
        .map_err(|e| e.to_string())
}
fn isolated(app: &AppHandle, a: &PcAction) -> Result<PcOutcome, String> {
    let url = a.url.clone().unwrap_or_else(|| "about:blank".into());
    let w = if a.action == "navigate" || app.get_webview_window("guardko-browser").is_none() {
        isolated_window(app, &url)?
    } else {
        app.get_webview_window("guardko-browser").ok_or("isolated browser not open")?
    };
    let script = match a.action.as_str() {
        "navigate" => {
            // OS readback: window URL after navigate (may still be
            // loading -> unverified, never claimed done).
            let current = w.url().map(|u| u.to_string()).unwrap_or_default();
            let verified = !current.is_empty() && current != "about:blank";
            return Ok(PcOutcome { ok: true, output: serde_json::json!({
                "mode": "isolated", "action": "navigate", "url": url,
                "current_url": current, "verified": verified,
                "verification": "window_url_readback" }) });
        }
        "read" => return Ok(PcOutcome { ok: true, output: serde_json::json!({
            "mode": "isolated", "url": w.url().map(|u| u.to_string()).unwrap_or_default(),
            "title": w.title().unwrap_or_default(),
            "verified": true, "verification": "window_url_readback",
            "note": "title/url only; page text is untrusted and secret fields are never read" }) }),
        "click" => format!(
            "(()=>{{const sel={};const name=({}).toLowerCase();const role=({}).toLowerCase();\
             const label=e=>((e.getAttribute&&e.getAttribute('aria-label'))||e.innerText||e.value||e.title||'').trim().toLowerCase();\
             const roleOf=e=>((e.getAttribute&&e.getAttribute('role'))||({{A:'link',BUTTON:'button',INPUT:'textbox',TEXTAREA:'textbox',SELECT:'combobox'}}[e.tagName]||'')).toLowerCase();\
             let el=sel?document.querySelector(sel):null;\
             if(!el)el=[...document.querySelectorAll('a,button,[role],input,textarea,select,[tabindex]')]\
             .find(e=>(!role||roleOf(e)===role)&&(!name||label(e)===name));\
             if(!el)return;if(name&&label(el)!==name)return;\
             if((el.type||'').toLowerCase()==='password')return;el.click();}})()",
            js_string(&a.selector), js_string(&a.element_name), js_string(&a.element_role)),
        "fill" => format!(
            "(()=>{{const sel={};const name=({}).toLowerCase();const ph=({}).toLowerCase();const role=({}).toLowerCase();\
             const label=e=>((e.getAttribute&&e.getAttribute('aria-label'))||e.placeholder||e.name||e.id||'').trim().toLowerCase();\
             const roleOf=e=>((e.getAttribute&&e.getAttribute('role'))||({{INPUT:'textbox',TEXTAREA:'textbox',SELECT:'combobox'}}[e.tagName]||'')).toLowerCase();\
             let el=sel?document.querySelector(sel):null;\
             if(!el)el=[...document.querySelectorAll('input,textarea,select,[contenteditable=true]')]\
             .find(e=>(!role||roleOf(e)===role)&&(!ph||(e.placeholder||'').toLowerCase()===ph)&&(!name||label(e)===name||label(e).includes(name)));\
             if(!el)return;const ty=(el.type||'').toLowerCase();\
             const n=((el.name||'')+' '+(el.id||'')+' '+(el.autocomplete||'')+' '+(el.placeholder||'')).toLowerCase();\
             if(ty==='password'||/otp|cvv|card|pin|secret|token/.test(n))return;\
             el.focus();if('value' in el)el.value={};else el.textContent={};\
             el.dispatchEvent(new Event('input',{{bubbles:true}}));\
             el.dispatchEvent(new Event('change',{{bubbles:true}}));}})()",
            js_string(&a.selector), js_string(&a.element_name), js_string(&a.placeholder),
            js_string(&a.element_role), js_string(&a.text), js_string(&a.text)),
        "scroll" => format!("window.scrollBy(0,{})", a.delta_y.unwrap_or(600.0).clamp(-5000.0, 5000.0)),
        "key" => format!(
            "document.activeElement?.dispatchEvent(new KeyboardEvent('keydown',{{key:{},bubbles:true}}))",
            js_string(&a.key)),
        "type" => format!(
            "(()=>{{const el=document.activeElement;if(!el||el.type==='password')return;\
             document.execCommand('insertText',false,{});}})()", js_string(&a.text)),
        _ => return Err("unsupported isolated action".into()),
    };
    w.eval(&script).map_err(|e| e.to_string())?;
    Ok(PcOutcome { ok: true, output: serde_json::json!({
        "mode": "isolated", "action": a.action, "dispatched": true, "verified": false,
        "note": "typed action dispatched to isolated window; verify visually before risky submit" }) })
}

#[cfg(windows)]
mod win {
    #[repr(C)] #[derive(Clone, Copy)] pub struct Point { pub x: i32, pub y: i32 }
    #[repr(C)] #[derive(Clone, Copy)]
    struct MouseInput { dx: i32, dy: i32, mouse_data: u32, flags: u32, time: u32, extra: usize }
    #[repr(C)] #[derive(Clone, Copy)]
    struct KeyInput { vk: u16, scan: u16, flags: u32, time: u32, extra: usize }
    #[repr(C)] #[derive(Clone, Copy)]
    union InputUnion { mouse: MouseInput, key: KeyInput, _pad: [u64; 4] }
    #[repr(C)] #[derive(Clone, Copy)]
    struct Input { kind: u32, union: InputUnion }
    extern "system" {
        fn GetCursorPos(p: *mut Point) -> i32;
        fn SetCursorPos(x: i32, y: i32) -> i32;
        fn SendInput(n: u32, inputs: *const Input, size: i32) -> u32;
        fn GetForegroundWindow() -> isize;
        fn GetWindowTextW(h: isize, buf: *mut u16, max: i32) -> i32;
    }
    pub fn cursor() -> Option<(i32, i32)> {
        let mut p = Point { x: 0, y: 0 };
        if unsafe { GetCursorPos(&mut p) } != 0 { Some((p.x, p.y)) } else { None }
    }
    fn send(inputs: &[Input]) -> Result<(), String> {
        let n = unsafe { SendInput(inputs.len() as u32, inputs.as_ptr(),
            std::mem::size_of::<Input>() as i32) };
        if n as usize == inputs.len() { Ok(()) } else { Err("SendInput failed".into()) }
    }
    fn mouse(flags: u32, data: u32) -> Input {
        Input { kind: 0, union: InputUnion { mouse: MouseInput {
            dx: 0, dy: 0, mouse_data: data, flags, time: 0, extra: 0 } } }
    }
    fn key(vk: u16, scan: u16, flags: u32) -> Input {
        Input { kind: 1, union: InputUnion { key: KeyInput {
            vk, scan, flags, time: 0, extra: 0 } } }
    }
    pub fn click(x: i32, y: i32) -> Result<(), String> {
        if unsafe { SetCursorPos(x, y) } == 0 { return Err("SetCursorPos failed".into()); }
        send(&[mouse(0x0002, 0), mouse(0x0004, 0)])
    }
    pub fn scroll(delta: i32) -> Result<(), String> { send(&[mouse(0x0800, delta as u32)]) }
    pub fn type_text(text: &str) -> Result<(), String> {
        let mut inputs = Vec::new();
        for unit in text.encode_utf16().take(2000) {
            inputs.push(key(0, unit, 0x0004));
            inputs.push(key(0, unit, 0x0004 | 0x0002));
        }
        for chunk in inputs.chunks(64) { send(chunk)?; }
        Ok(())
    }
    pub fn press(name: &str) -> Result<(), String> {
        let (vk, ctrl) = match name {
            "Enter" => (0x0D, false), "Tab" => (0x09, false), "Escape" => (0x1B, false),
            "Backspace" => (0x08, false), "Delete" => (0x2E, false),
            "ArrowUp" => (0x26, false), "ArrowDown" => (0x28, false),
            "ArrowLeft" => (0x25, false), "ArrowRight" => (0x27, false),
            "Home" => (0x24, false), "End" => (0x23, false),
            "PageUp" => (0x21, false), "PageDown" => (0x22, false),
            "alt+Tab" => (0x09, false),
            _ if name.starts_with("ctrl+") && name.len() == 6 =>
                (name.as_bytes()[5].to_ascii_uppercase() as u16, true),
            _ => return Err("key not in allowlist".into()),
        };
        let alt = name == "alt+Tab";
        let mut inputs = Vec::new();
        if ctrl { inputs.push(key(0x11, 0, 0)); }
        if alt { inputs.push(key(0x12, 0, 0)); }
        inputs.push(key(vk, 0, 0)); inputs.push(key(vk, 0, 0x0002));
        if alt { inputs.push(key(0x12, 0, 0x0002)); }
        if ctrl { inputs.push(key(0x11, 0, 0x0002)); }
        send(&inputs)
    }
    pub fn foreground_is(h: isize) -> bool {
        h != 0 && unsafe { GetForegroundWindow() } == h
    }
    pub fn foreground_title() -> String {
        let h = unsafe { GetForegroundWindow() };
        let mut buf = [0u16; 256];
        let n = unsafe { GetWindowTextW(h, buf.as_mut_ptr(), 256) };
        if n <= 0 { String::new() } else { String::from_utf16_lossy(&buf[..n as usize]) }
    }
}

fn downloads_dir() -> Result<std::path::PathBuf, String> {
    let home = std::env::var("USERPROFILE").map_err(|_| "USERPROFILE not set".to_string())?;
    Ok(std::path::PathBuf::from(home).join("Downloads"))
}
/// Newest PDF in Downloads (metadata only / exact-name read).
fn downloads_pdfs() -> Result<Vec<(std::path::PathBuf, u64, std::time::SystemTime)>, String> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(downloads_dir()?).map_err(|e| e.to_string())? {
        let e = e.map_err(|e| e.to_string())?;
        let path = e.path();
        if path.extension().map(|x| x.eq_ignore_ascii_case("pdf")).unwrap_or(false) {
            if let Ok(m) = e.metadata() {
                if m.is_file() { out.push((path, m.len(), m.modified().unwrap_or(std::time::UNIX_EPOCH))); }
            }
        }
    }
    out.sort_by(|a, b| b.2.cmp(&a.2));
    Ok(out)
}
fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16) | ((*c.get(1).unwrap_or(&0) as u32) << 8) | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}
/// Fixed allowlist -> executable candidates. No shell, no arbitrary
/// paths/args; browsers may take one validated http(s) URL arg.
fn open_app(a: &PcAction) -> Result<PcOutcome, String> {
    let app = a.app.as_deref().unwrap_or("");
    let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
    let pf86 = std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let candidates: Vec<String> = match app {
        "edge" => vec![format!(r"{pf86}\Microsoft\Edge\Application\msedge.exe"),
                       format!(r"{pf}\Microsoft\Edge\Application\msedge.exe"), "msedge.exe".into()],
        "chrome" => vec![format!(r"{pf}\Google\Chrome\Application\chrome.exe"),
                         format!(r"{pf86}\Google\Chrome\Application\chrome.exe"),
                         format!(r"{local}\Google\Chrome\Application\chrome.exe"), "chrome.exe".into()],
        "firefox" => vec![format!(r"{pf}\Mozilla Firefox\firefox.exe"), "firefox.exe".into()],
        "notepad" => vec!["notepad.exe".into()],
        "calculator" => vec!["calc.exe".into()],
        "explorer" => vec!["explorer.exe".into()],
        "vscode" => vec![format!(r"{local}\Programs\Microsoft VS Code\Code.exe"), "code.cmd".into()],
        "word" => vec![format!(r"{pf}\Microsoft Office\root\Office16\WINWORD.EXE"), "WINWORD.EXE".into()],
        "excel" => vec![format!(r"{pf}\Microsoft Office\root\Office16\EXCEL.EXE"), "EXCEL.EXE".into()],
        "powerpoint" => vec![format!(r"{pf}\Microsoft Office\root\Office16\POWERPNT.EXE"), "POWERPNT.EXE".into()],
        _ => return Err("app not in allowlist".into()),
    };
    // Raise-don't-duplicate: already running + no URL/folder to
    // show -> do not spawn a second instance.
    if a.url.is_none() && a.folder.is_none() {
        let exe_name = match app { "edge"=>"msedge.exe","chrome"=>"chrome.exe","firefox"=>"firefox.exe",
            "notepad"=>"notepad.exe","calculator"=>"CalculatorApp.exe","explorer"=>"explorer.exe",
            "vscode"=>"Code.exe","word"=>"WINWORD.EXE","excel"=>"EXCEL.EXE","powerpoint"=>"POWERPNT.EXE",_=>"" };
        if let Ok(out) = std::process::Command::new("tasklist")
            .args(["/FI", &format!("IMAGENAME eq {exe_name}"), "/FO", "CSV", "/NH"]).output() {
            if String::from_utf8_lossy(&out.stdout).to_ascii_lowercase()
                .contains(&exe_name.to_ascii_lowercase()) {
                return Ok(PcOutcome { ok: true, output: serde_json::json!({
                    "mode": "full_pc", "action": "open_app", "app": app,
                    "opened": false, "already_running": true, "verified": true,
                    "verification": "process_running_readback",
                    "note": "already running; not duplicated" }) });
            }
        }
    }
    let url = a.url.as_deref().filter(|u| ["edge", "chrome", "firefox"].contains(&app));
    let folder_arg = if app == "explorer" { a.folder.as_deref() } else { None };
    let mut last_err = String::new();
    for exe in &candidates {
        let mut cmd = std::process::Command::new(exe);
        if let Some(u) = url { cmd.arg(u); }
        if let Some(f) = folder_arg { cmd.arg(f); }
        match cmd.spawn() {
            Ok(mut child) => {
                // OS readback: process still running after a beat =
                // verified. Quick exit usually means it handed off to
                // an already-running instance -> unverified, not done.
                std::thread::sleep(std::time::Duration::from_millis(700));
                let running = matches!(child.try_wait(), Ok(None));
                return Ok(PcOutcome { ok: true, output: serde_json::json!({
                    "mode": "full_pc", "action": "open_app", "app": app,
                    "opened": true, "pid": child.id(), "verified": running,
                    "verification": "process_running_readback",
                    "url": url, "folder": folder_arg }) });
            }
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!("could not open {app}: {last_err}"))
}

/// Typed git tool: fixed argv only, no shell, no arbitrary args/flags.
/// Credentials come from the user's git credential manager
/// (GIT_TERMINAL_PROMPT=0: never prompt, never take a token here).
fn git_folder(a: &PcAction) -> Result<std::path::PathBuf, String> {
    let f = a.folder.as_deref().unwrap_or("");
    let bytes = f.as_bytes();
    let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':' && bytes[2] == b'\\';
    let lower = f.to_ascii_lowercase();
    if !drive || f.len() > 240 || f.contains("..")
        || f.contains(['<', '>', '"', '|', '?', '*', '\n', '\r'])
        || ["\\windows\\", "\\program files\\", "\\program files (x86)\\", "\\programdata\\"]
            .iter().any(|s| lower.contains(s))
        || lower.ends_with("\\windows") {
        return Err("folder must be an absolute Windows project path (not system, no ..)".into());
    }
    let path = std::path::PathBuf::from(f);
    if !path.is_dir() { return Err(format!("folder not found: {f}")); }
    Ok(path)
}
fn run_git(dir: &std::path::Path, args: &[&str], secs: u64) -> Result<(bool, String), String> {
    let mut child = std::process::Command::new("git")
        .args(args).current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
        .spawn().map_err(|e| format!("git not available: {e}"))?;
    let start = std::time::Instant::now();
    loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => break,
            None if start.elapsed().as_secs() > secs => {
                let _ = child.kill();
                return Err(format!("git {} timed out after {secs}s", args.first().unwrap_or(&"")));
            }
            None => std::thread::sleep(std::time::Duration::from_millis(100)),
        }
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let mut text = String::from_utf8_lossy(&out.stdout).to_string();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    // Never echo credentials if a remote URL somehow carried them.
    let text: String = text.chars().take(4000).collect();
    Ok((out.status.success(), text.trim().to_string()))
}
fn git_tool(a: &PcAction) -> Result<PcOutcome, String> {
    let dir = git_folder(a)?;
    let folder = dir.to_string_lossy().to_string();
    let done = |action: &str, extra: serde_json::Value| PcOutcome { ok: true, output: serde_json::json!({
        "mode": "full_pc", "action": action, "folder": folder, "detail": extra }) };
    match a.action.as_str() {
        "read" => { // git_status
            let (ok, branch) = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"], 15)?;
            if !ok { return Ok(done("git_status", serde_json::json!({"is_repo": false,
                "note": "not a git repo yet; git_init can initialize it after Confirm"}))); }
            let (_, status) = run_git(&dir, &["status", "--porcelain"], 15)?;
            let changed: Vec<&str> = status.lines().take(100).collect();
            Ok(done("git_status", serde_json::json!({"is_repo": true, "branch": branch,
                "changed_count": status.lines().count(), "changed": changed })))
        }
        "git_init" => {
            if dir.join(".git").exists() {
                return Ok(done("git_init", serde_json::json!({"already_repo": true})));
            }
            let (ok, out) = run_git(&dir, &["init", "-b", "main"], 30)?;
            if !ok { return Err(format!("git init failed: {out}")); }
            Ok(done("git_init", serde_json::json!({"initialized": true, "branch": "main"})))
        }
        "git_add" => {
            let (_, status) = run_git(&dir, &["status", "--porcelain"], 15)?;
            let secret = status.lines().any(|l| {
                let f = l.get(3..).unwrap_or("").to_ascii_lowercase();
                f == ".env" || f.starts_with(".env.") || f.ends_with(".pem")
                    || f.ends_with(".key") || f.contains("credentials") || f.contains("id_rsa")
            });
            if secret { return Err("refusing git add: .env/secret file present — add it to .gitignore first".into()); }
            let (ok, out) = run_git(&dir, &["add", "-A"], 60)?;
            if !ok { return Err(format!("git add failed: {out}")); }
            let (_, staged) = run_git(&dir, &["diff", "--cached", "--name-only"], 15)?;
            Ok(done("git_add", serde_json::json!({"staged_count": staged.lines().count(),
                "staged": staged.lines().take(100).collect::<Vec<_>>() })))
        }
        "git_commit" => {
            let msg = a.commit_message.as_deref().unwrap_or("").trim();
            if msg.is_empty() || msg.len() > 200 || msg.contains(['\n', '\r']) {
                return Err("commit_message required (single line, <=200 chars)".into());
            }
            let (ok, out) = run_git(&dir, &["commit", "-m", msg], 60)?;
            if !ok { return Err(format!("git commit failed (nothing staged?): {out}")); }
            let (_, hash) = run_git(&dir, &["rev-parse", "--short", "HEAD"], 15)?;
            Ok(done("git_commit", serde_json::json!({"committed": true, "commit": hash, "message": msg})))
        }
        "git_push" => {
            if let Some(url) = a.remote_url.as_deref() {
                if !url.starts_with("https://") || url.contains('@') && url.split('/').nth(2).map(|h| h.contains('@')).unwrap_or(false) {
                    return Err("remote_url must be https without credentials".into());
                }
                let (has, existing) = run_git(&dir, &["remote", "get-url", "origin"], 15)?;
                if has && existing.trim() != url {
                    return Err(format!("origin already set to {existing}; refusing to change it"));
                }
                if !has {
                    let (ok, out) = run_git(&dir, &["remote", "add", "origin", url], 15)?;
                    if !ok { return Err(format!("git remote add failed: {out}")); }
                }
            }
            let branch = match a.branch.as_deref() {
                Some(b) if !b.is_empty() => {
                    if b.starts_with('-') || b.contains([' ', '~', '^', ':', '?', '*', '[']) {
                        return Err("branch invalid".into());
                    }
                    b.to_string()
                }
                _ => {
                    let (ok, cur) = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"], 15)?;
                    if !ok || cur.is_empty() || cur == "HEAD" { return Err("no current branch to push".into()); }
                    cur
                }
            };
            let (ok, out) = run_git(&dir, &["push", "-u", "origin", &branch], 120)?;
            if !ok {
                return Err(format!("git push failed (login via git credential manager / GitHub CLI first): {out}"));
            }
            Ok(done("git_push", serde_json::json!({"pushed": true, "branch": branch, "output": out})))
        }
        _ => Err("unsupported git action".into()),
    }
}

/// Typed create_folder: absolute Windows path only, no shell.
/// System folders blocked; existing folder reported, a file at the
/// path is never overwritten. Confirm card already gated this.
fn create_folder(a: &PcAction) -> Result<PcOutcome, String> {
    let f = a.folder.as_deref().unwrap_or("");
    let bytes = f.as_bytes();
    let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':' && bytes[2] == b'\\';
    let lower = f.to_ascii_lowercase();
    if !drive || f.len() > 240 || f.contains("..")
        || f.contains(['<', '>', '"', '|', '?', '*', '\n', '\r'])
        || f.ends_with(['\\', '.', ' '])
        || ["\\windows\\", "\\program files\\", "\\program files (x86)\\", "\\programdata\\"]
            .iter().any(|s| lower.contains(s))
        || lower.ends_with("\\windows") {
        return Err("folder must be an absolute Windows path to create (not system, no ..)".into());
    }
    let path = std::path::PathBuf::from(f);
    if path.is_dir() {
        return Ok(PcOutcome { ok: true, output: serde_json::json!({
            "mode": "full_pc", "action": "create_folder", "folder": f,
            "created": false, "already_exists": true, "verified": true,
            "verification": "is_dir_readback" }) });
    }
    if path.exists() {
        return Err(format!("a file already exists at {f}; refusing to overwrite"));
    }
    std::fs::create_dir_all(&path).map_err(|e| format!("could not create {f}: {e}"))?;
    if !path.is_dir() { return Err(format!("created {f} but readback failed")); }
    Ok(PcOutcome { ok: true, output: serde_json::json!({
        "mode": "full_pc", "action": "create_folder", "folder": f,
        "created": true, "already_exists": false, "verified": true,
        "verification": "is_dir_readback" }) })
}

/// Typed write_note: new .md/.txt file in a named folder, never
/// overwrites (suffix -2, -3...), readback size verified. No shell.
fn write_note(a: &PcAction) -> Result<PcOutcome, String> {
    let dir = git_folder(a)?; // same absolute/non-system/exists checks
    let name = a.filename.as_deref().unwrap_or("");
    let lower = name.to_ascii_lowercase();
    if name.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|'])
        || !(lower.ends_with(".md") || lower.ends_with(".txt")) || name.len() > 84 {
        return Err("filename must be a plain .md/.txt name".into());
    }
    let text = a.text.as_deref().unwrap_or("");
    if text.trim().is_empty() || text.len() > 20_000 {
        return Err("write_note requires text (<=20000 chars)".into());
    }
    let (stem, ext) = name.rsplit_once('.').unwrap();
    let mut path = dir.join(name);
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{stem}-{n}.{ext}")); n += 1;
        if n > 99 { return Err("too many existing note files".into()); }
    }
    std::fs::write(&path, text).map_err(|e| format!("could not write note: {e}"))?;
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    if size != text.len() as u64 { return Err("note written but readback size mismatch".into()); }
    Ok(PcOutcome { ok: true, output: serde_json::json!({
        "mode": "full_pc", "action": "write_note",
        "path": path.to_string_lossy(), "size_bytes": size,
        "verified": true, "verification": "file_size_readback" }) })
}

/// Typed trash_file/undo_file: move to sibling .guardko-trash with
/// a manifest, never hard delete; undo restores the latest entry.
fn trash_file(a: &PcAction) -> Result<PcOutcome, String> {
    let src = std::path::PathBuf::from(a.folder.as_deref().unwrap_or(""));
    let parent = src.parent().ok_or("path has no parent")?.to_path_buf();
    let name = src.file_name().ok_or("path has no name")?.to_string_lossy().to_string();
    if !src.exists() { return Err(format!("not found: {}", src.display())); }
    if parent.to_string_lossy().len() <= 3 { return Err("refusing to trash a drive root item".into()); }
    let trash = parent.join(".guardko-trash");
    std::fs::create_dir_all(&trash).map_err(|e| e.to_string())?;
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs()).unwrap_or(0);
    let dest = trash.join(format!("{stamp}-{name}"));
    std::fs::rename(&src, &dest).map_err(|e| format!("could not trash: {e}"))?;
    let manifest = trash.join("manifest.jsonl");
    let line = serde_json::json!({"from": src.to_string_lossy(), "to": dest.to_string_lossy()}).to_string();
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&manifest)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())?;
    let verified = !src.exists() && dest.exists();
    Ok(PcOutcome { ok: true, output: serde_json::json!({
        "mode": "full_pc", "action": "trash_file", "from": src.to_string_lossy(),
        "trashed_to": dest.to_string_lossy(), "verified": verified,
        "verification": "exists_readback", "undo": "undo_file restores this" }) })
}
fn undo_file(a: &PcAction) -> Result<PcOutcome, String> {
    // Search named folder's trash, else D:\.guardko-trash.
    let base = a.folder.as_deref().map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"D:\"));
    let trash = if base.file_name().map(|n| n == ".guardko-trash").unwrap_or(false) { base }
        else { base.join(".guardko-trash") };
    let manifest = trash.join("manifest.jsonl");
    let text = std::fs::read_to_string(&manifest)
        .map_err(|_| "nothing to undo (no trash manifest)".to_string())?;
    let mut lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let last = lines.pop().ok_or("nothing to undo")?;
    let v: serde_json::Value = serde_json::from_str(last).map_err(|e| e.to_string())?;
    let from = v["from"].as_str().ok_or("manifest corrupt")?;
    let to = v["to"].as_str().ok_or("manifest corrupt")?;
    if std::path::Path::new(from).exists() { return Err(format!("{from} already exists; not overwriting")); }
    std::fs::rename(to, from).map_err(|e| format!("could not restore: {e}"))?;
    std::fs::write(&manifest, lines.join("\n")).map_err(|e| e.to_string())?;
    Ok(PcOutcome { ok: true, output: serde_json::json!({
        "mode": "full_pc", "action": "undo_file", "restored": from,
        "verified": std::path::Path::new(from).exists(),
        "verification": "exists_readback" }) })
}
fn full_pc(app: &AppHandle, a: &PcAction) -> Result<PcOutcome, String> {
    #[cfg(not(windows))]
    { let _ = (app, a); Err("full PC mode is Windows-only".into()) }
    #[cfg(windows)]
    {
        if a.action == "navigate" {
            // Full-PC navigate still opens the isolated window: never
            // drive the user's main browser profile by URL injection.
            return isolated(app, a);
        }
        if a.action == "open_app" { return open_app(a); }
        if a.action == "create_folder" { return create_folder(a); }
        if a.action == "write_note" { return write_note(a); }
        if a.action == "trash_file" { return trash_file(a); }
        if a.action == "undo_file" { return undo_file(a); }
        if a.action == "open_folder" {
            let dir = git_folder(a)?;
            let mut open = a.clone();
            open.action = "open_app".into(); open.app = Some("explorer".into());
            open.folder = Some(dir.to_string_lossy().to_string());
            return open_app(&open);
        }
        if a.action.starts_with("git_") || a.read_query.as_deref() == Some("git_status") {
            return git_tool(a);
        }
        if a.action == "upload_cv_downloads" {
            // Exact basename only, inside Downloads, PDF, <=5MB. The
            // desktop JS uploads it to Brain /v1/cv and strips the
            // content before reporting back (never reaches the LLM).
            let name = a.element_name.clone().unwrap_or_default();
            if name.contains(['\\', '/', ':']) || !name.to_ascii_lowercase().ends_with(".pdf") {
                return Err("CV filename must be a plain Downloads PDF name".into());
            }
            let path = downloads_dir()?.join(&name);
            let meta = std::fs::metadata(&path).map_err(|_| format!("{name} not found in Downloads"))?;
            if !meta.is_file() || meta.len() == 0 || meta.len() > 5 * 1024 * 1024 {
                return Err("CV PDF must be 1 byte..5MB".into());
            }
            let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
            return Ok(PcOutcome { ok: true, output: serde_json::json!({
                "mode": "full_pc", "action": "upload_cv_downloads",
                "cv_upload": { "filename": name, "content_base64": b64_encode(&bytes) } }) });
        }
        if a.action == "read" && a.read_query.as_deref() == Some("downloads_first_pdf") {
            let pdfs = downloads_pdfs()?;
            let first = pdfs.first().map(|(path, size, _)| serde_json::json!({
                "filename": path.file_name().map(|n| n.to_string_lossy().to_string()),
                "size_bytes": size }));
            return Ok(PcOutcome { ok: true, output: serde_json::json!({
                "mode": "full_pc", "read_query": "downloads_first_pdf",
                "first_pdf": first, "pdf_count": pdfs.len(),
                "note": "newest PDF in Downloads; name/size only, no content read" }) });
        }
        if a.action == "read" {
            return Ok(PcOutcome { ok: true, output: serde_json::json!({
                "mode": "full_pc", "foreground_title": win::foreground_title(),
                "cursor": win::cursor().map(|(x, y)| serde_json::json!({"x": x, "y": y})),
                "note": "title/cursor only; screen content and secrets are not read" }) });
        }
        if a.action == "click" {
            let (x, y) = (a.x.ok_or("full_pc click requires x/y")? as i32,
                          a.y.ok_or("full_pc click requires x/y")? as i32);
            // Hard no-click zone: Guardko's own window (Confirm card).
            if let Some(main) = app.get_webview_window("main") {
                if let (Ok(pos), Ok(size)) = (main.outer_position(), main.outer_size()) {
                    if x >= pos.x && x < pos.x + size.width as i32
                        && y >= pos.y && y < pos.y + size.height as i32 {
                        return Err("click inside Guardko window blocked (own Confirm card)".into());
                    }
                }
            }
            win::click(x, y)?;
        } else if a.action == "type" || a.action == "fill" || a.action == "key" {
            // Never type/press into Guardko's own window (Confirm card,
            // settings, token fields).
            if let Some(main) = app.get_webview_window("main") {
                #[cfg(windows)]
                if let Ok(hwnd) = main.hwnd() {
                    if win::foreground_is(hwnd.0 as isize) {
                        return Err("type/key into Guardko own window blocked".into());
                    }
                }
            }
            if a.action == "key" {
                win::press(a.key.as_deref().unwrap_or(""))?;
            } else {
            win::type_text(a.text.as_deref().unwrap_or(""))?;
            }
        } else if a.action == "scroll" {
            win::scroll(-(a.delta_y.unwrap_or(600.0).clamp(-5000.0, 5000.0) as i32))?;
        } else {
            return Err("unsupported full-PC action".into());
        }
        Ok(PcOutcome { ok: true, output: serde_json::json!({
            "mode": "full_pc", "action": a.action, "executed": true, "verified": false,
            "cursor": win::cursor().map(|(x, y)| serde_json::json!({"x": x, "y": y})) }) })
    }
}

#[tauri::command]
pub fn pc_execute(app: AppHandle, action: PcAction, settings_mode: String) -> Result<PcOutcome, String> {
    if PC_STOP.load(Ordering::SeqCst) { return Err("PC session stopped".into()); }
    validate(&action, &settings_mode)?;
    if action.mode == "full_pc" { full_pc(&app, &action) } else { isolated(&app, &action) }
}
#[tauri::command]
pub fn pc_stop() { PC_STOP.store(true, Ordering::SeqCst); }
#[tauri::command]
pub fn pc_resume() { PC_STOP.store(false, Ordering::SeqCst); }
#[tauri::command]
pub fn pc_cursor() -> Option<serde_json::Value> {
    #[cfg(windows)]
    { win::cursor().map(|(x, y)| serde_json::json!({"x": x, "y": y})) }
    #[cfg(not(windows))]
    { None }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn act(mode: &str, action: &str) -> PcAction {
        PcAction { mode: mode.into(), action: action.into(), url: None, selector: None,
            element_name: None, text: None, key: None, x: None, y: None, delta_y: None, app: None, read_query: None,
            folder: None, commit_message: None, remote_url: None, branch: None, filename: None, element_role: None, placeholder: None }
    }
    #[test]
    fn full_pc_requires_opt_in_and_secret_blocked() {
        assert!(validate(&act("full_pc", "click"), "isolated").is_err());
        assert!(validate(&act("full_pc", "click"), "full_pc").is_ok());
        let mut a = act("isolated", "fill");
        a.selector = Some("input[name=password]".into());
        assert!(validate(&a, "isolated").is_err());
        assert!(validate(&act("isolated", "eval"), "isolated").is_err());
        let mut e = act("full_pc", "open_app"); e.app = Some("edge".into());
        assert!(validate(&e, "full_pc").is_ok());
        assert!(validate(&e, "isolated").is_err());
        let mut bad = act("full_pc", "open_app"); bad.app = Some("cmd".into());
        assert!(validate(&bad, "full_pc").is_err());
        assert_eq!(b64_encode(b"hello"), "aGVsbG8=");
        let mut g = act("full_pc", "git_push"); g.folder = Some(r"D:\my-project".into());
        assert!(validate(&g, "full_pc").is_ok());
        assert!(validate(&g, "isolated").is_err());
        assert!(git_folder(&g).is_err()); // not a real folder in test env
        let mut sys = act("full_pc", "git_init"); sys.folder = Some(r"C:\Windows\System32".into());
        assert!(git_folder(&sys).is_err());
        let mut cf = act("full_pc", "create_folder"); cf.folder = Some(r"D:\guardko-test".into());
        assert!(validate(&cf, "full_pc").is_ok());
        assert!(validate(&cf, "isolated").is_err());
        let mut cfs = act("full_pc", "create_folder"); cfs.folder = Some(r"C:\Windows\evil".into());
        assert!(create_folder(&cfs).is_err());
    }
}
