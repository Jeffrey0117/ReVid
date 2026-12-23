# ReVid

Local-first desktop video viewer, editor, and "theater" for online courses. Sibling of RePic (images).

## Stack
- Electron 45 (shell) + React 19 + Vite 8
- Tailwind CSS v4 (`@tailwindcss/vite`)
- Plyr (video player), ffmpeg-static (all video processing via spawned ffmpeg)
- No TypeScript — plain `.jsx` / `.cjs`. Tests: `npm test` (node:test, `src/**/*.test.mjs`).
- Entry: `electron/main.cjs` (main process) loads Vite dev server (`localhost:3001`) or `dist/`; renderer entry `src/main.jsx` → `src/App.jsx`

## Directory structure

```
electron/
  main.cjs       ← Main process: start-up, the window (state, mini-player, music mini-panel), file open; calls each ipc-*.cjs
  ipc-*.cjs      ← IPC handlers, one module per area, each exporting register…({ getMainWindow }):
                   file-pickers, video-tools (screenshots/gif/compress/audio/speed/concat/crop), batch-cut,
                   transcription (whisper queue, subtitles, translate), study (dictionary, saves), clip-export
                   (cut-ranges, reel), show-library, plugins, theater-media (sessions, thumbnails, download),
                   revid-files, upload
  encode-output.cjs        ← H264_ENCODE_ARGS per encoder; replaceOriginalFile() (safe swap of an encode over its source)
  ffmpeg-runner.cjs        ← runFfmpeg() job runner: per-op tracking, cancel-ffmpeg IPC backend, kill-all-on-quit
  theater-store.cjs        ← Atomic theater-data.json persistence (tmp→rename, .bak recovery, save chain)
  local-video-protocol.cjs ← local-video:// range-request protocol handler
  web-guard.cjs            ← What internet pages may do: course views load http(s) only, course pages get no camera/mic/clipboard/etc.
  safe-command.cjs         ← findOnPath(): start programs by full path from PATH, never by bare name; leaveLaunchFolder()
  preload.cjs    ← contextBridge → window.electronAPI (IPC surface, fs helpers, path)
  start.cjs      ← Dev launcher: spawns electron pointing at project root
src/
  App.jsx        ← Root: toolbar, 3 view modes (grid / viewer / theater), wires all dialogs (~2300 lines)
  main.jsx       ← React root; theme.jsx + i18n.jsx providers
  components/    ← Grid, thumbnail bar (VideoThumbnailBar: left sidebar or bottom filmstrip), + *Dialog.jsx tool dialogs (Screenshot, Gif, Compress, Audio, Speed, BatchCrop, BatchRename, Concat)
  components/icons/ ← Inline SVG icon components
  features/
    viewer/      ← VideoViewer (single-video Plyr playback)
    editor/      ← VideoEditor + CropOverlay + TrimTimeline (spatial crop / trim)
    mini-player/ ← Floating always-on-top mini player window
    theater/     ← Online course viewer: webview/YouTube playback (page-injected scripts in webviewScripts.js), folders, upload, export, progress tracking
  hooks/         ← useVideoFileSystem, useKeyboardNav, useSortFilter, usePins, usePlaybackSpeed, useWebTheater, useYouTubePlayer
  utils/         ← revidFile (validation), videoMetadata, videoThumbnails, youtubeUrl, platformDetect, webviewVideoDetector
docs/FEATURE-PLAN.md
```

## Key concepts

- **Three view modes** (`App.jsx`): `grid` (thumbnail browser), `viewer` (single video + tools), `theater` (online course player). Persisted in `localStorage`.
- **`local-video://` protocol** — privileged scheme, handler in `electron/local-video-protocol.cjs` with HTTP 206 range support for smooth seeking. Renderer MUST build URLs via `toLocalVideoUrl()` from `src/utils/localVideoUrl.js` (per-segment encoding; thumbnail/metadata caches are keyed by the URL string) — never hand-build `local-video:///` strings.
- **ffmpeg pipeline** — Despite README mentioning WebCodecs, actual processing spawns `ffmpeg-static`: crop, screenshots, GIF, compress, extract-audio, speed, concat, download. All ops run through `runFfmpeg()` in `electron/ffmpeg-runner.cjs` (per-op job tracking, `cancel-ffmpeg` IPC, killed on quit); progress streams back via `*-progress` events. Tool dialogs cancel their op on unmount.
- **IPC surface** — All native ops go through `window.electronAPI` (defined in `preload.cjs`) ↔ `ipcMain.handle` in `main.cjs`. fs/path helpers are exposed directly in preload.
- **Theater mode** — Adds online course URLs (YouTube via `YouTubePlayer`, others via `CourseWebview` embedded webview). Tracks playback progress (saved every 3s), folders, thumbnails, persistent per-platform sessions. Data persisted to disk via `load/save-theater-data`.
- **.revid files** — JSON export/import format for courses/collections; validated by `utils/revidFile.js`; supports OS file-association open (`onOpenRevidFile`).
- **Mini player** — Separate frameless always-on-top `BrowserWindow`, time-synced via IPC.
- **i18n + theme** — `i18n.jsx` (provider; texts in `src/i18n/en.js` and `zh-TW.js`) and `theme.jsx` (dark/light) React context providers; `t()` for all strings.

## Commands

```bash
npm install
npm run electron:dev   # concurrently: vite dev (3001) + wait-on + electron
npm run dev            # vite only (browser, no electron APIs)
npm run build          # vite build → dist/
npm run preview        # preview built dist/
npm run electron:build # the installer: vite build + electron-builder → release/
```

## Packaging

`npm run electron:build` (about 3 minutes, one at a time) writes `release/ReVid Setup <version>.exe` (NSIS, about 146 MB), its `.blockmap`, `latest.yml`, and the unpacked app in `release/win-unpacked/` (414 MB). `npm run release` does the same and publishes to GitHub Releases; `npm run dist:mac` must run on macOS. Bump `version` first: an installed copy does not take the same version as an update.

- What goes in is `build.files` in `package.json`: `dist/`, `electron/`, `plugins/`, `revid.png`, plus the four `dependencies` and what they need. A file the main process opens next to itself (`path.join(__dirname, '../x')`) must be listed there; `src/utils/packagingConfig.test.mjs` checks it, and that no `!` rule takes a file the app loads.
- Of the 414 MB unpacked, Electron's own `ReVid.exe` is 251, `ffmpeg.exe` 83, and `app.asar` (the app's code, data and fonts) 25. Trimming the app's own files moves the installer very little.
- `electronLanguages` keeps three of Chromium's 55 language files. A new app language needs its locale added there.
- To see what a build holds: `npx asar list release/win-unpacked/resources/app.asar`.

`npm test` runs the node:test files. There is no lint or typecheck script.

Start-up speed: `npm run build && bash scripts/measure-startup-runs.sh 5` starts the real main process against the built renderer (own empty profile, port 3001 must be free) and prints time-to-window, first paint and memory per run plus the median. Measure before and after anything that touches launch.

## Keeping launch fast
- Nothing remote may sit ahead of the app's module script in `index.html` (`async`, never `defer`: deferred and module scripts run in document order).
- Dialogs and tools opened on demand are loaded with `lazyDialog()` (`src/utils/lazyDialog.jsx`), not imported at the top of `App.jsx`. Heavy libraries used by one feature (`hls.js`, `@react-pdf/renderer`) are `import()`ed where they are used.
- In `electron/`, a module that `main.cjs` requires at the top must not do work at load time (build tables, read big files, spawn). Do it on first use. `src/utils/startupWiring.test.mjs` checks these.

## Coding rules
- Inline-style heavy; theme values come from `useTheme()` (`theme.bg`, `theme.accent`, …) rather than CSS classes.
- All user-facing strings via `t()` from `useI18n()` — add each key to both `src/i18n/en.js` and `src/i18n/zh-TW.js` (a test fails when one is missing).
- Native/filesystem/ffmpeg work belongs in `main.cjs` behind an `ipcMain.handle`, exposed through `preload.cjs`; never import node `fs`/`child_process` in renderer code.
- IPC handlers return `{ success, ... }` / `{ success: false, error }` result objects.
- A new IPC handler goes in the `electron/ipc-*.cjs` module for its area (new area → new module, registered from `setupIpcHandlers()`), not in `main.cjs`. Keep these modules directly in `electron/`: the source checks only scan that folder's top level. Handlers reach the window through `getMainWindow()`, never a saved reference.
- `src/utils/mainIpcHandlers.test.mjs` loads the real `main.cjs` with a stand-in Electron and compares what each handler answers (and the ffmpeg commands it builds) with `src/utils/fixtures/mainIpc.golden.json`. A handler change that is meant: `REVID_UPDATE_GOLDEN=1 npm test`, then read the fixture diff.
- Never `spawn('name')` by bare name — on Windows the current folder (the opened video's folder) is searched first. Use `findOnPath()` from `electron/safe-command.cjs`.
- Anything a LAN device or web page can reach before a token check must answer with a status code, never throw (an exception there is uncaught in the main process).
- Course URLs from files, sync or saved data are untrusted: http(s) only (`isSafeCourseUrl` in `src/utils/revidFile.js`).
