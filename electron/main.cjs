const { app, BrowserWindow, ipcMain, protocol, shell, net, session } = require('electron');
const createFamily = require('family-kit');
const path = require('path');
const fs = require('fs');
const { setFfmpegProgressWindowGetter, killAllFfmpegJobs, getH264Encoder } = require('./ffmpeg-runner.cjs');
const { cleanupWhisperTemp } = require('./whisper-runner.cjs');
const pluginHost = require('./plugin-host.cjs');
const { applyAppMenu } = require('./app-menu.cjs');
const lanServer = require('./lan-server.cjs');
const grabServer = require('./grab-server.cjs');
const { registerTheaterStore, drainTheaterSaves } = require('./theater-store.cjs');
const { registerSyncClient, drainSyncRequests } = require('./sync-client.cjs');
const { registerLocalVideoProtocol } = require('./local-video-protocol.cjs');
const webGuard = require('./web-guard.cjs');
const { leaveLaunchFolder } = require('./safe-command.cjs');
// The IPC handlers, one module per area of the app. Each registers its own
// channels when setupIpcHandlers() calls it.
const { registerFilePickers } = require('./ipc-file-pickers.cjs');
const { registerVideoTools } = require('./ipc-video-tools.cjs');
const { registerBatchCut } = require('./ipc-batch-cut.cjs');
const { registerTranscription } = require('./ipc-transcription.cjs');
const { registerStudyTools } = require('./ipc-study.cjs');
const { registerClipExport, stopReelRunner } = require('./ipc-clip-export.cjs');
const { registerShowLibrary } = require('./ipc-show-library.cjs');
const { registerPlugins } = require('./ipc-plugins.cjs');
const { registerTheaterMedia } = require('./ipc-theater-media.cjs');
const { registerRevidFiles } = require('./ipc-revid-files.cjs');
const { registerUpload } = require('./ipc-upload.cjs');

// Opened from Explorer, the app starts in the folder of the video. Programs
// started by name are looked for there first on Windows, so a node.exe or
// reg.exe placed beside a shared video would run. Step out before anything is
// started. Packaged builds only: in development the project folder is the
// current folder on purpose.
if (app.isPackaged) {
    process.argv = leaveLaunchFolder({
        argv: process.argv,
        cwd: process.cwd(),
        execPath: process.execPath,
        chdir: (dir) => process.chdir(dir)
    });
}

// Course pages come from the internet: decide what they may load and which
// permissions they get, for every session, before any of them exists.
webGuard.install({
    app,
    isAppSession: (ses) => ses === session.defaultSession,
    openExternal: (url) => { shell.openExternal(url).catch(() => {}); }
});

// Auto-update (packaged builds only): check GitHub Releases on launch and every
// half hour while open, download in the background, then tell the window so it
// can offer "restart to update" (and install on the next quit regardless).
const UPDATE_CHECK_MS = 30 * 60 * 1000;
const FIRST_UPDATE_CHECK_MS = 6000;
// How long after launch the hardware-encoder probe runs (see whenReady).
const ENCODER_WARMUP_MS = 5000;
let updater = null;
let readyUpdate = null; // version downloaded and waiting for a restart

function setupAutoUpdater() {
    // Registered in every build so the renderer can always ask; in a dev
    // build there is simply never an update ready.
    ipcMain.handle('update-status', () => ({ version: readyUpdate }));
    ipcMain.handle('install-update', () => {
        if (!updater || !readyUpdate) return { success: false, error: 'No update ready' };
        // Silent install, then start the new version.
        setImmediate(() => updater.quitAndInstall(true, true));
        return { success: true };
    });

    if (!app.isPackaged) return;
    // Squirrel.Mac refuses to apply an update whose signature it cannot verify,
    // and the macOS build is unsigned (no Apple Developer certificate). Checking
    // anyway would download the payload and then fail at install time, so the
    // Mac build is told about new versions by the download page instead.
    if (process.platform === 'darwin') return;
    // Loading electron-updater takes ~100-300 ms of main-process time, and in a
    // packaged build the main process is also what serves the renderer its
    // files. So it is loaded together with the first check, after first paint
    // and the start of playback, not while the window is still coming up.
    setTimeout(startUpdateChecks, FIRST_UPDATE_CHECK_MS);
}

function startUpdateChecks() {
    let autoUpdater;
    try {
        ({ autoUpdater } = require('electron-updater'));
    } catch (e) {
        console.error('[updater] electron-updater unavailable:', e.message);
        return;
    }
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('error', (err) => console.error('[updater] error:', err?.message || err));
    autoUpdater.on('update-available', (info) => console.log('[updater] update available:', info?.version));
    autoUpdater.on('update-downloaded', (info) => {
        readyUpdate = info?.version || '?';
        console.log('[updater] downloaded:', readyUpdate);
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('update-ready', { version: readyUpdate });
        }
    });
    updater = autoUpdater;
    const check = () => {
        if (readyUpdate) return; // one is already waiting for a restart
        autoUpdater.checkForUpdates().catch((e) => console.error('[updater] check failed:', e?.message || e));
    };
    // ReVid often stays open for days, so keep looking after the first check.
    check();
    setInterval(check, UPDATE_CHECK_MS);
}

// Register local-video:// protocol for range-request support.
// corsEnabled: the player and the thumbnails load it with crossOrigin so a
// canvas can read the frames; without it Electron 45 refuses those requests
// and no local video plays (webSecurity: false stopped covering this).
protocol.registerSchemesAsPrivileged([
    { scheme: 'local-video', privileges: { stream: true, supportFetchAPI: true, bypassCSP: true, corsEnabled: true } }
]);

let mainWindow = null;
let miniPlayerWindow = null;
// The window is created after the handlers are registered and can be created
// again (macOS), so the handler modules ask for it each time they need it.
const getMainWindow = () => mainWindow;

// ffmpeg progress percentages go to the main window
setFfmpegProgressWindowGetter(() => mainWindow);

// Origin the renderer is served from. Dev uses the Vite server; packaged builds
// serve dist/ over a loopback HTTP server (see startRendererServer) instead of
// file://. A real http://localhost origin is required for the YouTube IFrame
// API — from file:// the embed origin is "null" and YouTube errors (code 153).
let rendererBaseUrl = null;

const STATIC_MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
    '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
    '.ttf': 'font/ttf', '.map': 'application/json'
};

// Serve the built renderer (dist/) from 127.0.0.1 on a FIXED port so the origin
// — and therefore localStorage (last folder, pins, speed…) — stays stable across
// launches. Falls back to the next few ports only if one is already taken.
function startRendererServer() {
    const http = require('http');
    const root = path.join(__dirname, '../dist');
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            try {
                const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
                let filePath = path.normalize(path.join(root, urlPath === '/' ? 'index.html' : urlPath));
                if (!filePath.startsWith(root)) { res.writeHead(403); res.end(); return; }
                if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
                    filePath = path.join(root, 'index.html'); // SPA fallback
                }
                res.writeHead(200, { 'Content-Type': STATIC_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
                fs.createReadStream(filePath).pipe(res);
            } catch {
                res.writeHead(500); res.end();
            }
        });
        const tryListen = (port, attemptsLeft) => {
            server.once('error', (err) => {
                if (err.code === 'EADDRINUSE' && attemptsLeft > 0) tryListen(port + 1, attemptsLeft - 1);
                else reject(err);
            });
            server.listen(port, '127.0.0.1', () => {
                resolve(`http://localhost:${server.address().port}`);
            });
        };
        tryListen(31847, 9);
    });
}

// Remember the window size/position across launches. A bigger viewer area also
// means video is scaled less, so it looks sharper in windowed mode.
const getWindowStatePath = () => path.join(app.getPath('userData'), 'window-state.json');

const loadWindowState = () => {
    try { return JSON.parse(fs.readFileSync(getWindowStatePath(), 'utf-8')); } catch { return null; }
};

// Set when the window is shrunk to the floating music mini-panel, so we can
// restore the real size and never persist the tiny bounds.
let savedMusicBounds = null;
// Whether the window was maximized before entering the mini-panel, so leaving
// it re-maximizes instead of restoring the maximized size as a normal window.
let savedMusicMaximized = false;
// Whether the window is currently in the mini-panel layout. Guards the restore
// so calling set-music-mini(false) when already normal is a harmless no-op.
let isMusicMini = false;
// The user's own "pin on top" choice (toolbar button). Kept separate from the
// mini-panel's forced on-top so leaving the mini-panel restores it, and
// persisted in window-state.json so it survives restarts.
let userAlwaysOnTop = false;

const saveWindowState = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
        const b = savedMusicBounds || mainWindow.getNormalBounds();
        const isMaximized = savedMusicBounds ? savedMusicMaximized : mainWindow.isMaximized();
        fs.writeFileSync(getWindowStatePath(), JSON.stringify({ ...b, isMaximized, alwaysOnTop: userAlwaysOnTop }));
    } catch {}
};

// Save shortly after the user stops resizing/moving, not only on close — a
// close that skips the 'close' event (crash, kill, updater) would lose it.
let saveWindowStateTimer = null;
const scheduleSaveWindowState = () => {
    if (isMusicMini) return; // never persist the tiny mini-panel bounds
    clearTimeout(saveWindowStateTimer);
    saveWindowStateTimer = setTimeout(saveWindowState, 500);
};

// Keep a restored (non-maximized) window within the display it lands on, so a
// stale full-screen-sized state never comes back as an oversized window.
const fitToWorkArea = (saved) => {
    if (!saved?.width || !saved?.height) return null;
    try {
        const { screen } = require('electron');
        const hasPos = Number.isFinite(saved.x) && Number.isFinite(saved.y);
        const wa = (hasPos ? screen.getDisplayMatching(saved) : screen.getPrimaryDisplay()).workArea;
        const width = Math.min(saved.width, Math.round(wa.width * 0.9));
        const height = Math.min(saved.height, Math.round(wa.height * 0.9));
        const fits = hasPos && saved.x >= wa.x && saved.y >= wa.y
            && saved.x + width <= wa.x + wa.width && saved.y + height <= wa.y + wa.height;
        return fits
            ? { x: saved.x, y: saved.y, width, height }
            : { x: wa.x + Math.round((wa.width - width) / 2), y: wa.y + Math.round((wa.height - height) / 2), width, height };
    } catch {
        return null;
    }
};

function createWindow() {
    const saved = loadWindowState();
    const bounds = fitToWorkArea(saved);

    // If launched to open a video ("Open with ReVid"), hand the path to the
    // renderer up-front via preload argv so it boots straight into the player —
    // no flash of the grid UI before the video appears.
    const launchFile = app._pendingOpenFile || findOpenableFileInArgs(process.argv);
    const launchVideo = (launchFile && isVideoFile(launchFile)) ? launchFile : null;

    mainWindow = new BrowserWindow({
        width: bounds?.width || 1280,
        height: bounds?.height || 820,
        x: bounds?.x,
        y: bounds?.y,
        minWidth: 640,
        minHeight: 480,
        title: 'ReVid',
        show: false,
        frame: false,
        backgroundColor: '#000000',
        icon: path.join(__dirname, '../revid.png'),
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            additionalArguments: [
                // Lets preload find the subtitle cache without an IPC round-trip.
                `--revid-userdata=${app.getPath('userData')}`,
                ...(launchVideo ? [`--revid-open=${launchVideo}`] : [])
            ],
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: false,
            webSecurity: false,
            webviewTag: true
        }
    });

    // The renderer opens it from argv, so don't also push it over IPC.
    if (launchVideo) initialFileHandled = true;

    // Re-apply the bounds: at fractional display scaling (e.g. 125%) the
    // constructor rounds the size up, so the window would grow every launch.
    if (bounds) mainWindow.setBounds(bounds);
    if (saved?.isMaximized) mainWindow.maximize();
    userAlwaysOnTop = !!saved?.alwaysOnTop;
    if (userAlwaysOnTop) mainWindow.setAlwaysOnTop(true);

    applyAppMenu();

    const isDev = !app.isPackaged;
    mainWindow.loadURL(rendererBaseUrl);
    if (isDev) {
        mainWindow.webContents.openDevTools();
    }

    // Never let the app's top frame navigate away from itself — e.g. when a URL
    // is dragged into the window, keep the app loaded instead of browsing to it.
    mainWindow.webContents.on('will-navigate', (e, navUrl) => {
        if (rendererBaseUrl && !navUrl.startsWith(rendererBaseUrl)) e.preventDefault();
    });

    // Show only once the first frame is painted — avoids the black window →
    // UI-repaint flash users see on cold start.
    mainWindow.once('ready-to-show', () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
    });
    setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) mainWindow.show();
    }, 2000);

    mainWindow.on('close', saveWindowState);
    for (const evt of ['resize', 'move', 'maximize', 'unmaximize']) {
        mainWindow.on(evt, scheduleSaveWindowState);
    }
}

// Theater persistence, ffmpeg job running and the local-video:// protocol
// live in their own modules: theater-store.cjs, ffmpeg-runner.cjs,
// local-video-protocol.cjs. Most IPC handlers live in ipc-*.cjs; what is
// registered here directly is what reads or changes the window itself.

function setupIpcHandlers() {
    // 鴨鴨家族（family-kit）：偵測/一鍵安裝同一家的其他 app；IPC 只信任主視窗
    try {
        const family = createFamily({
            selfId: 'revid',
            cacheDir: path.join(app.getPath('userData'), 'family-kit'),
            shell,
            fetch: (url, init) => net.fetch(url, init),
            userAgent: `ReVid/${app.getVersion()}`,
            log: (...a) => console.warn('[family]', ...a),
        });
        family.registerIpc(ipcMain, {
            prefix: 'family',
            isTrusted: (sender) => !!mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents,
        });
    } catch (e) {
        console.warn('[family] init failed:', e.message);
    }

    // Renderer signals it has mounted and wired its IPC listeners — open the
    // launch file immediately (no fixed delay) instead of guessing with a timer.
    ipcMain.on('renderer-ready', (e) => {
        if (mainWindow && !mainWindow.isDestroyed() && e.sender === mainWindow.webContents) {
            flushInitialFile();
        }
    });

    // Fetch a YouTube video's real title via oEmbed (for music-album song names).
    ipcMain.handle('fetch-youtube-title', async (_event, url) => {
        if (!url) return { success: false };
        try {
            const https = require('https');
            const api = `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`;
            const body = await new Promise((resolve, reject) => {
                const req = https.get(api, { timeout: 8000, headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
                    if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode)); return; }
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
            });
            return { success: true, title: JSON.parse(body).title || '' };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Theater data persistence (load-theater-data / save-theater-data)
    registerTheaterStore();

    // Cloud sync transport + sync-state.json (sync-request / load / save-sync-state)
    registerSyncClient();

    registerFilePickers({ getMainWindow });
    registerVideoTools({ getMainWindow });
    registerBatchCut({ getMainWindow });
    registerTranscription({ getMainWindow });

    // --- Watch on another device ---

    // The share's token lives beside the app's other data, so the link a
    // phone bookmarked still works after a restart.
    lanServer.setStatePath(app.getPath('userData'));
    ipcMain.handle('lan-start', async (_event, { folder }) => await lanServer.start({ folder }));
    ipcMain.handle('lan-stop', () => lanServer.stop());
    ipcMain.handle('lan-status', () => lanServer.status());
    ipcMain.handle('lan-rotate', () => lanServer.rotateToken());
    // A share that was on when the app closed comes back on, rather than the
    // phone finding nothing there.
    lanServer.resume().then((r) => {
        if (r?.resumed) console.log(`[lan] resumed share: ${r.url}`);
    }).catch(() => { /* nothing was saved */ });

    // --- A URL sent over from the browser extension ---
    //
    // The renderer does the downloading, which means this reuses the same
    // save dialog and the same ffmpeg path as pasting a link by hand — one
    // code path, already tested, and the user still sees where the file goes.
    grabServer.setStatePath(app.getPath('userData'));
    grabServer.start((url) => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.webContents.send('grab-url', { url });
    }).then((r) => {
        if (r.success) console.log(`[grab] listening on 127.0.0.1:${r.port}`);
        else console.log(`[grab] not listening: ${r.error}`);
    });
    ipcMain.handle('grab-status', () => grabServer.status());
    ipcMain.handle('grab-rotate', () => ({ token: grabServer.rotateToken() }));

    registerStudyTools({ getMainWindow });
    registerClipExport({ getMainWindow });
    registerShowLibrary();
    registerPlugins({ getMainWindow });

    // --- Mini Player IPC Handlers ---

    ipcMain.handle('mini-player-open', (event, options = {}) => {
        if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) {
            miniPlayerWindow.focus();
            miniPlayerWindow.webContents.send('mini-player-init', options);
            return { success: true, alreadyOpen: true };
        }

        const baseUrl = rendererBaseUrl;

        miniPlayerWindow = new BrowserWindow({
            width: 400,
            height: 250,
            minWidth: 200,
            minHeight: 130,
            frame: false,
            alwaysOnTop: true,
            resizable: true,
            transparent: false,
            skipTaskbar: false,
            title: 'Mini Player',
            webPreferences: {
                preload: path.join(__dirname, 'preload.cjs'),
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: false,
                webSecurity: false
            }
        });

        miniPlayerWindow.loadURL(`${baseUrl}/?mode=mini-player`);

        miniPlayerWindow.webContents.once('did-finish-load', () => {
            if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) {
                miniPlayerWindow.webContents.send('mini-player-init', options);
            }
        });

        miniPlayerWindow.on('closed', () => {
            miniPlayerWindow = null;
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('mini-player-closed');
            }
        });

        return { success: true };
    });

    ipcMain.handle('mini-player-close', () => {
        if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) {
            miniPlayerWindow.close();
            miniPlayerWindow = null;
        }
        return { success: true };
    });

    ipcMain.handle('mini-player-set-opacity', (event, opacity) => {
        if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) {
            const clamped = Math.max(0.2, Math.min(1.0, opacity));
            miniPlayerWindow.setOpacity(clamped);
            return { success: true, opacity: clamped };
        }
        return { success: false, error: 'Mini player not open' };
    });

    ipcMain.on('mini-player-time-sync', (event, data) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('mini-player-update', data);
        }
    });

    ipcMain.on('mini-player-send', (event, data) => {
        if (miniPlayerWindow && !miniPlayerWindow.isDestroyed()) {
            miniPlayerWindow.webContents.send('mini-player-update', data);
        }
    });

    // --- Custom title-bar window controls (frameless window) ---
    ipcMain.on('window-minimize', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize(); });
    ipcMain.on('window-maximize', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMaximized()) mainWindow.unmaximize();
        else mainWindow.maximize();
    });
    ipcMain.on('window-close', () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close(); });

    // --- Music mini-panel: shrink the whole window to a floating player ---
    ipcMain.handle('set-music-mini', (_event, enter) => {
        if (!mainWindow || mainWindow.isDestroyed()) return { success: false };
        const MINI_W = 400, MINI_H = 92;
        if (enter) {
            if (!savedMusicBounds) {
                savedMusicMaximized = mainWindow.isMaximized();
                savedMusicBounds = mainWindow.getNormalBounds();
            }
            // Flag first so the resize events below aren't persisted.
            isMusicMini = true;
            clearTimeout(saveWindowStateTimer);
            if (mainWindow.isMaximized()) mainWindow.unmaximize();
            mainWindow.setMinimumSize(300, 80);
            mainWindow.setAlwaysOnTop(true);
            mainWindow.setSize(MINI_W, MINI_H);
            // Fixed-size panel: removes the window's edge resize zones so the
            // bottom progress bar is clickable (clicks there were resizing).
            mainWindow.setResizable(false);
            try {
                const { screen } = require('electron');
                const wa = screen.getPrimaryDisplay().workArea;
                mainWindow.setPosition(wa.x + wa.width - MINI_W - 20, wa.y + wa.height - MINI_H - 20);
            } catch {}
        } else {
            // Already in the normal layout — nothing to restore. (Lets the
            // renderer safely re-assert "not mini" without clobbering the size.)
            if (!isMusicMini) return { success: true };
            isMusicMini = false;
            mainWindow.setResizable(true);
            mainWindow.setAlwaysOnTop(userAlwaysOnTop);
            mainWindow.setMinimumSize(640, 480);
            if (savedMusicBounds) {
                mainWindow.setBounds(savedMusicBounds);
                if (savedMusicMaximized) mainWindow.maximize();
                savedMusicBounds = null;
                savedMusicMaximized = false;
                scheduleSaveWindowState();
            } else {
                // Never leave the window stuck at the tiny mini size.
                const cur = mainWindow.getBounds();
                if (cur.width < 640 || cur.height < 480) {
                    mainWindow.setSize(1100, 720);
                    mainWindow.center();
                }
            }
        }
        return { success: true };
    });

    // --- Always on Top ---

    ipcMain.handle('set-always-on-top', (_event, value) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            userAlwaysOnTop = !!value;
            mainWindow.setAlwaysOnTop(userAlwaysOnTop);
            saveWindowState();
            return { success: true, alwaysOnTop: userAlwaysOnTop };
        }
        return { success: false };
    });

    ipcMain.handle('get-always-on-top', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            return { success: true, alwaysOnTop: userAlwaysOnTop };
        }
        return { success: false, alwaysOnTop: false };
    });

    registerTheaterMedia({ getMainWindow });
    registerRevidFiles({ getMainWindow });
    registerUpload({ getMainWindow });
}

// --- File association / "Open with" support ---
// Video extensions ReVid can play directly. Keep in sync with the renderer
// (useVideoFileSystem) and getFilesInDirectory in preload.cjs.
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.avi', '.mkv'];

const isVideoFile = (filePath) =>
    !!filePath && VIDEO_EXTENSIONS.includes(path.extname(filePath).toLowerCase());

// Push a .revid collection to the renderer (theater import).
const handleRevidFileOpen = (filePath) => {
    if (!filePath || !filePath.endsWith('.revid')) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            const data = JSON.parse(content);
            mainWindow.webContents.send('open-revid-file', { filePath, data });
        } catch {}
    }
};

// Push a plain video file to the renderer so it plays that exact file
// (and loads its folder for next/prev), instead of falling back to the
// last-used folder / Desktop.
const handleVideoFileOpen = (filePath) => {
    if (!isVideoFile(filePath)) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('open-video-file', { filePath });
    }
};

// Route an opened file to the right handler by extension (renderer must be ready).
const dispatchFileOpen = (filePath) => {
    if (filePath.endsWith('.revid')) handleRevidFileOpen(filePath);
    else if (isVideoFile(filePath)) handleVideoFileOpen(filePath);
};

// Open a file now if the window's renderer is ready; otherwise queue it so the
// did-finish-load handler can deliver it once the IPC listeners are wired. This
// closes a race where a second-instance file arrives mid-startup and the
// 'open-video-file' message would be dropped.
const handleFileOpen = (filePath) => {
    if (!filePath) return;
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
        dispatchFileOpen(filePath);
    } else {
        app._pendingOpenFile = filePath;
    }
};

// Find the first openable file (video or .revid) in a process argv array.
// Skips Electron/Chromium flags (anything starting with "-") and the exe path.
const findOpenableFileInArgs = (argv) => {
    for (const arg of argv.slice(1)) {
        if (!arg || arg.startsWith('-')) continue;
        if ((arg.endsWith('.revid') || isVideoFile(arg)) && fs.existsSync(arg)) {
            return arg;
        }
    }
    return null;
};

// Deliver the file the app was launched with (argv on Windows/Linux, or a
// queued macOS open-file). Driven by the renderer's 'renderer-ready' signal so
// it fires the instant React has wired its IPC listeners — no fixed delay — with
// a timed fallback in did-finish-load. Idempotent: runs at most once.
let initialFileHandled = false;
const flushInitialFile = () => {
    if (initialFileHandled) return;
    const target = app._pendingOpenFile || findOpenableFileInArgs(process.argv);
    if (!target) return;
    initialFileHandled = true;
    app._pendingOpenFile = null;
    dispatchFileOpen(target);
};

// Single-instance lock: when a file is "opened with" ReVid while it is already
// running, Windows/Linux launch a second process. Forward that file to the
// existing window and focus it instead of spawning a duplicate app.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    app.on('second-instance', (_event, rawArgv, workingDirectory) => {
        // The other process's paths are relative to where it was started.
        const argv = rawArgv.map((arg, i) => (
            i > 0 && arg && !arg.startsWith('-') && !path.isAbsolute(arg) && workingDirectory
                ? path.resolve(workingDirectory, arg)
                : arg
        ));
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
        const target = findOpenableFileInArgs(argv);
        if (target) handleFileOpen(target);
    });
}

// macOS: open-file event (covers both initial launch and already-running app)
app.on('open-file', (event, filePath) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) {
        handleFileOpen(filePath);
    } else {
        // Store for when the window is ready
        app._pendingOpenFile = filePath;
    }
});

app.whenReady().then(async () => {
    // Resolve the renderer origin: Vite in dev, a loopback static server when
    // packaged (a real http origin so the YouTube IFrame API works — file://
    // yields a "null" origin that YouTube rejects with error 153).
    if (app.isPackaged) {
        try {
            rendererBaseUrl = await startRendererServer();
        } catch (e) {
            console.error('[renderer-server] failed, falling back to file://:', e?.message || e);
            rendererBaseUrl = `file://${path.join(__dirname, '../dist/index.html')}`;
        }
    } else {
        rendererBaseUrl = 'http://localhost:3001';
    }

    // local-video:// protocol handler with range request support
    registerLocalVideoProtocol(protocol);

    setupIpcHandlers();
    createWindow();
    setupAutoUpdater();

    // Warm the hardware-encoder probe so the first export doesn't stall on it.
    // Not right now: it starts ffmpeg (80 MB to read from disk) up to three
    // times, competing with the renderer that is loading at this very moment.
    // An export that begins earlier simply runs the probe itself and waits.
    setTimeout(() => { getH264Encoder(); }, ENCODER_WARMUP_MS).unref();

    // Reclaim transcription temp files abandoned by a crash or a hard stop
    // (an interrupted run leaves a wav of ~2MB per minute of video).
    cleanupWhisperTemp();

    // Make the bundled plugins available on first run.
    try {
        pluginHost.seedBundledPlugins(path.join(__dirname, '..'));
    } catch (e) {
        console.error('[plugins] seeding failed:', e?.message || e);
    }

    // After the window loads, open any file passed on the command line (Windows/
    // Linux) or queued from a macOS open-file event before the window existed.
    // Fallback in case the renderer-ready signal never arrives (it normally
    // fires first and opens the file with no wait).
    mainWindow.webContents.once('did-finish-load', () => {
        setTimeout(flushInitialFile, 800);
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// Let any in-flight theater-data write finish before the process exits,
// otherwise the atomic tmp→rename sequence can be cut off mid-way.
// will-quit (not before-quit) fires after all windows have closed, so the
// renderer's pagehide flush has already been delivered and sits on the chain.
// The timeout bounds a hung write so quitting can never wedge the app.
let quitFlushed = false;
app.on('will-quit', (event) => {
    if (quitFlushed) return;
    quitFlushed = true;
    event.preventDefault();
    killAllFfmpegJobs(); // don't leave orphaned encoders behind
    stopReelRunner(); // and no orphaned Chromium either
    lanServer.stop({ quitting: true }); // remembered, so it resumes next launch
    Promise.race([
        Promise.allSettled([drainTheaterSaves(), drainSyncRequests()]),
        new Promise((resolve) => setTimeout(resolve, 2000)),
    ]).finally(() => app.quit());
});
