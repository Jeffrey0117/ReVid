// Loads electron/main.cjs in plain node with a stand-in for Electron, so the
// IPC handlers can be called from a test. Electron itself cannot be started
// here; what this gives is every handler the real main process registers,
// with ffmpeg, the dialogs and the window replaced by recorders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);

// Anything not spelled out answers with a function that does nothing.
const loose = (known = {}) => new Proxy(known, {
    get: (target, key) => (key in target ? target[key] : () => undefined)
});

function fakeElectron(state) {
    const webContents = () => loose({
        send: (channel, payload) => { state.sent.push({ channel, payload }); },
        isLoading: () => false
    });

    class BrowserWindow {
        constructor(options) {
            this.options = options;
            this.webContents = webContents();
            state.windows.push(this);
            return loose(this);
        }
        static getAllWindows() { return state.windows; }
        isDestroyed() { return false; }
        isMaximized() { return false; }
        isMinimized() { return false; }
        isVisible() { return true; }
        getNormalBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
        getBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
    }

    const app = loose({
        isPackaged: false,
        _pendingOpenFile: null,
        getPath: (name) => (name === 'temp' ? state.temp : state.userData),
        getVersion: () => '0.0.0-test',
        requestSingleInstanceLock: () => true,
        whenReady: () => Promise.resolve(),
        commandLine: loose()
    });

    const ipcMain = {
        handle: (channel, fn) => {
            if (state.handlers.has(channel)) state.duplicates.push(channel);
            state.handlers.set(channel, fn);
        },
        on: (channel, fn) => {
            if (state.listeners.has(channel)) state.duplicates.push(channel);
            state.listeners.set(channel, fn);
        }
    };

    const dialog = {
        showOpenDialog: async (_win, options) => { state.dialogs.push({ kind: 'open', options }); return state.dialogResult; },
        showSaveDialog: async (_win, options) => { state.dialogs.push({ kind: 'save', options }); return state.dialogResult; }
    };

    const session = loose({
        defaultSession: loose({ webRequest: loose() }),
        fromPartition: (name) => { state.partitions.push(name); return loose({ clearStorageData: async () => {} }); }
    });

    return loose({
        app, BrowserWindow, ipcMain, dialog, session,
        protocol: loose(),
        shell: loose({
            showItemInFolder: (target) => { state.shell.push({ show: target }); },
            openPath: (target) => { state.shell.push({ open: target }); }
        }),
        net: loose(),
        Menu: loose({ buildFromTemplate: () => loose() }),
        screen: loose({ getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }) })
    });
}

// Modules that would reach outside the test: real ffmpeg, open ports, downloads.
function stubs(state, real) {
    return {
        'ffmpeg-runner.cjs': () => ({
            ...real(),
            setFfmpegProgressWindowGetter: () => {},
            killAllFfmpegJobs: () => {},
            getH264Encoder: async () => state.encoder,
            runFfmpeg: async (job) => {
                // The list a join reads is deleted afterwards; keep what it said.
                const at = job.args.indexOf('concat');
                const listed = at >= 0 ? fs.readFileSync(job.args[job.args.indexOf('-i') + 1], 'utf8') : undefined;
                state.ffmpeg.push(listed === undefined ? job : { ...job, listed });
                return state.ffmpegResults.shift() || { code: 0, cancelled: false, stderrTail: '' };
            }
        }),
        'lan-server.cjs': () => loose({
            resume: async () => ({}),
            start: async () => ({ success: false, error: 'not in a test' }),
            status: () => ({ running: false })
        }),
        'grab-server.cjs': () => loose({
            start: async () => ({ success: false, error: 'not in a test' }),
            status: () => ({ running: false }),
            rotateToken: () => 'token'
        }),
        'whisper-runner.cjs': () => ({
            ...real(),
            cleanupWhisperTemp: () => {},
            getWhisperStatus: () => ({ binaryReady: false, modelReady: false }),
            ensureWhisper: async () => ({ binaryReady: false, modelReady: false })
        }),
        'plugin-host.cjs': () => ({ ...real(), seedBundledPlugins: () => {} })
    };
}

export async function loadMainProcess() {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'revid-main-'));
    const state = {
        scratch,
        userData: path.join(scratch, 'userData'),
        temp: path.join(scratch, 'temp'),
        handlers: new Map(),
        listeners: new Map(),
        duplicates: [],
        sent: [],
        windows: [],
        dialogs: [],
        dialogResult: { canceled: true, filePaths: [] },
        partitions: [],
        shell: [],
        ffmpeg: [],
        ffmpegResults: [],
        encoder: 'libx264',
        timers: []
    };
    fs.mkdirSync(state.userData, { recursive: true });
    fs.mkdirSync(state.temp, { recursive: true });

    const electron = fakeElectron(state);
    const electronDir = path.join(root, 'electron');
    for (const key of Object.keys(require.cache)) {
        if (key.startsWith(electronDir)) delete require.cache[key];
    }

    const originalLoad = Module._load;
    const realTimers = { setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
    const quiet = { log: console.log, warn: console.warn };
    const held = (kind) => (fn, ms) => {
        state.timers.push({ kind, ms });
        return { unref() { return this; }, ref() { return this; }, hasRef: () => false };
    };

    Module._load = function load(request, parent, isMain) {
        if (request === 'electron') return electron;
        if (request === 'family-kit') return () => ({ registerIpc: () => {} });
        if (request.startsWith('.') && parent?.filename?.startsWith(electronDir)) {
            const real = () => originalLoad.call(this, request, parent, isMain);
            const stub = stubs(state, real)[path.basename(request)];
            if (stub) return stub();
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    // Start-up schedules its slow jobs for later; none of them belong in a test.
    globalThis.setTimeout = held('timeout');
    globalThis.setInterval = held('interval');
    console.log = () => {};
    console.warn = () => {};
    try {
        require(path.join(electronDir, 'main.cjs'));
        // whenReady().then(...) runs the set-up; give it its turns.
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    } finally {
        // Some handlers ask for electron again when they are called.
        Module._load = function load(request, parent, isMain) {
            if (request === 'electron' && parent?.filename?.startsWith(electronDir)) return electron;
            return originalLoad.call(this, request, parent, isMain);
        };
        globalThis.setTimeout = realTimers.setTimeout;
        globalThis.setInterval = realTimers.setInterval;
        console.log = quiet.log;
        console.warn = quiet.warn;
    }

    return {
        ...state,
        state,
        invoke: (channel, ...args) => {
            const fn = state.handlers.get(channel);
            if (!fn) throw new Error(`no handler for ${channel}`);
            return fn({ sender: state.windows[0]?.webContents }, ...args);
        },
        emit: (channel, ...args) => state.listeners.get(channel)({ sender: state.windows[0]?.webContents }, ...args),
        cleanup: () => { fs.rmSync(scratch, { recursive: true, force: true }); }
    };
}

// Paths and timestamps differ from run to run; what matters is the rest.
export function stable(value, main) {
    const swaps = [[main.scratch, '<TMP>']];
    const text = JSON.stringify(value, (key, v) => {
        if (typeof v !== 'string') return v;
        let out = v;
        for (const [from, to] of swaps) out = out.split(from).join(to);
        out = out.replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\d{13}/g, '<T>');
        // The wording after an error code is the operating system's.
        return /^E[A-Z]+: /.test(out) ? out.split(':')[0] : out;
    });
    return JSON.parse(text);
}
