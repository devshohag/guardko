# Guardko Windows Corner Companion (Phase 1.6)

Tauri v2 app: transparent, always-on-top, skip-taskbar window docked
bottom-right. Collapsed it is the 96×96 Guardian Fox; clicking (or a
pending Confirm Card) expands the same window to a 380×560 Voice & Chat
Drawer. Single expandable window chosen over two windows so mood, chat
and confirm state never split across webviews.

## Features

- **5-state Fox** (idle/listening/working/asking/alert): transparent
  192×192 WebP sprites in `src/assets/fox/` (PNG fallback there, then the
  reference `src/assets/fox-*.png`), with an inline-SVG fallback if no
  sprite loads. Status dot, bubble text, badge (pending + brief).
  **IDLE is 100% static** (no infinite animation, so DWM/GPU can sleep);
  subtle animation runs only on active states. **Low Power (Static)**
  setting and `prefers-reduced-motion` disable all animation.
- **Live Brain sync**: SSE via `fetch` ReadableStream on `/v1/stream`
  (Bearer header — browser WebSocket cannot set headers), reconnect
  backoff, `/v1/character/state` polling fallback every 30s.
- **Chat drawer**: history from `GET /v1/chat`, send via `POST /v1/chat`,
  bubbles persist locally (localStorage) and merge/dedupe by id.
- **Confirm Card**: first pending approval, 60s countdown from server
  `expires_at`, Confirm → `POST /v1/approve/:id`, Cancel →
  `POST /v1/dismiss/:id` (both Bearer-authenticated). Local hide is
  only a fallback when Cancel cannot reach Brain, and the UI says so
  (Brain still holds it until expiry).
- **Honest status**: the idle card shows "All Systems Protected" only
  when connected AND every Brain connector reports live in character
  state (`connectors` summary); otherwise "Connected (mock data)",
  "Setup needed", or "Brain disconnected", with per-connector modes.
- **Voice**: Web Speech API recognition (Ctrl+Space global shortcut or
  mic button) into a chat bubble; speech synthesis for replies.
  Voice language setting: Auto / Bangla (bn-BD) / English (en-US); interim speech appends after typed text, finals submit once. **Silent Mode** toggle disables TTS + sounds. WebView2 speech support
  varies by Windows version — typed input always works.
- **Emergency stop**: **Ctrl+Alt+Esc** globally (Ctrl+Shift+Esc is Task
  Manager), or **double-Esc inside the Guardko window** (two presses
  within 450ms). Bare Escape is never registered system-wide, so Esc in
  other Windows apps is untouched. Stop cancels in-flight work (abort
  stream/approve/chat fetches, stop mic/TTS, mood → idle), then cleanly
  reconnects. If Confirm was already sent, the UI says Brain may have
  executed it and re-checks state — it never claims a sent approval was
  cancelled. Tray menu also has Emergency Stop / Silent / Quit.
- **Settings**: Brain URL (https, http loopback only, no query/fragment; validated in JS and Rust on load and save — invalid settings open Settings and do not connect) + token (≥16
  chars), stored in the app-data `settings.json` under the per-user
  Windows profile. Not OS-keyring backed yet — anyone with access to
  your Windows user profile can read it. Token is never logged and is
  redacted from UI errors.

## Windows build

Prerequisites: Windows 10/11, WebView2 runtime, Rust stable
(`rustup`), Node 22, Microsoft C++ Build Tools.

```powershell
cd apps\desktop-win
npm install
npm run dev     # tauri dev (serves src/ on 127.0.0.1:1420)
npm run build   # unsigned NSIS installer in src-tauri\target\release\bundle\nsis\
npm test        # frontend logic tests (any OS)
```

CI: `.github/workflows/desktop-win.yml` builds on `windows-latest` and
uploads the NSIS installer artifact. The installer is **unsigned**
(SmartScreen will warn) until a code-signing certificate is added.

## Verification status

Frontend logic (mood machine, double-Esc, countdown, backoff, chat
store, SSE parser, URL/redaction) is unit-tested with `node --test` and
wired into the root `npm test`. The Rust/Tauri side was authored on
Linux without a Windows toolchain — first real compile is the CI
workflow above or a local Windows `npm run build`.

Fox avatar assets are stored base64 in git; run
`src/assets/decode-assets.ps1` (Windows) or `decode-assets.sh` before
building/running if sprites are missing. Tauri icons likewise:
`node scripts/check-icons.mjs --decode` decodes and validates the real
`src-tauri/icons/icon.png` / `icon.ico`. CI decodes both automatically.
