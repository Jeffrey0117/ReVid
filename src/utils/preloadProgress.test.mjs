// The calls in preload.cjs that report progress: each listens on its channel
// only while its own request is in flight, hands the right part of each event
// to the caller, and stops listening whether the request ends well or badly.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);

function loadPreload() {
    const listeners = new Map();   // channel -> Set of handlers
    const pending = [];            // requests in flight
    const exposed = {};
    const ipcRenderer = {
        on: (channel, fn) => { (listeners.get(channel) || listeners.set(channel, new Set()).get(channel)).add(fn); },
        removeListener: (channel, fn) => { listeners.get(channel)?.delete(fn); },
        invoke: (channel, ...args) => new Promise((resolve, reject) => { pending.push({ channel, args, resolve, reject }); }),
        send: () => {}
    };
    const electron = { ipcRenderer, contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } } };
    const file = path.join(root, 'electron', 'preload.cjs');
    delete require.cache[file];
    const originalLoad = Module._load;
    Module._load = function load(request, ...rest) {
        return request === 'electron' ? electron : originalLoad.call(this, request, ...rest);
    };
    try { require(file); } finally { Module._load = originalLoad; }
    return {
        api: exposed.electronAPI,
        pending,
        listening: () => [...listeners].filter(([, set]) => set.size).map(([channel]) => channel).sort(),
        emit: (channel, payload) => { for (const fn of listeners.get(channel) || []) fn({}, payload); }
    };
}

// method, arguments before the callback, request channel, request argument,
// progress channel, an event, what the callback should then be given.
const VIDEO = 'C:/v/a.mp4';
const CASES = [
    ['extractScreenshots', [{ a: 1 }], 'extract-screenshots', { a: 1 }, 'screenshot-progress', 40, 40],
    ['compressVideo', [{ a: 1 }], 'compress-video', { a: 1 }, 'compress-progress', 41, 41],
    ['extractAudio', [{ a: 1 }], 'extract-audio', { a: 1 }, 'audio-progress', 42, 42],
    ['speedVideo', [{ a: 1 }], 'speed-video', { a: 1 }, 'speed-progress', 43, 43],
    ['concatVideos', [{ a: 1 }], 'concat-videos', { a: 1 }, 'concat-progress', 44, 44],
    ['createGif', [{ a: 1 }], 'create-gif', { a: 1 }, 'gif-progress', 45, 45],
    ['cropVideo', [{ a: 1 }], 'crop-video', { a: 1 }, 'crop-progress', 46, 46],
    ['cropVideo', [{ opId: 'editor-export' }], 'crop-video', { opId: 'editor-export' }, 'editor-export-progress', 47, 47],
    ['findSegmentMatches', [{ a: 1 }], 'find-segment-matches', { a: 1 }, 'segment-scan-progress', { index: 2 }, { index: 2 }],
    ['whisperSetup', [{ flavor: 'cpu' }], 'whisper-setup', { flavor: 'cpu' }, 'whisper-setup-progress', { pct: 5 }, { pct: 5 }],
    ['retranscribeVideo', [VIDEO], 'retranscribe-video', { videoPath: VIDEO }, 'whisper-event', { videoPath: VIDEO, type: 'cue' }, { videoPath: VIDEO, type: 'cue' }],
    ['transcribeVideo', [VIDEO], 'transcribe-video', { videoPath: VIDEO }, 'whisper-event', { videoPath: VIDEO, type: 'done' }, { videoPath: VIDEO, type: 'done' }],
    ['translateSubtitles', [{ videoPath: VIDEO, cues: [] }], 'translate-subtitles', { videoPath: VIDEO, cues: [] }, 'translate-progress', { videoPath: VIDEO, pct: 60 }, 60],
    ['cutRanges', [{ a: 1 }], 'cut-ranges', { a: 1 }, 'cut-ranges-progress', 70, 70],
    ['renderReel', [{ a: 1 }], 'render-reel', { a: 1 }, 'render-reel-progress', { stage: 'cut', pct: 3 }, { stage: 'cut', pct: 3 }],
    ['uploadVideoFile', [VIDEO, { apiUrl: 'x' }], 'upload-video-file', { filePath: VIDEO, config: { apiUrl: 'x' } }, 'upload-progress', { filePath: VIDEO, pct: 80 }, 80],
    ['uploadToPokkit', [VIDEO, 'tok'], 'upload-to-pokkit', { filePath: VIDEO, token: 'tok' }, 'upload-progress', { filePath: VIDEO, pct: 81 }, 81]
];

for (const [method, args, channel, sent, progressChannel, event, expected] of CASES) {
    test(`${method} listens on ${progressChannel} only while its request runs`, async () => {
        const p = loadPreload();
        const got = [];
        assert.deepEqual(p.listening(), []);

        const call = p.api[method](...args, (value) => got.push(value));
        assert.deepEqual(p.listening(), [progressChannel]);
        assert.equal(p.pending.length, 1);
        assert.equal(p.pending[0].channel, channel);
        assert.deepEqual(p.pending[0].args, [sent]);

        p.emit(progressChannel, event);
        assert.deepEqual(got, [expected]);

        p.pending[0].resolve({ success: true, n: 1 });
        assert.deepEqual(await call, { success: true, n: 1 });
        assert.deepEqual(p.listening(), [], 'stopped listening');
        p.emit(progressChannel, event);
        assert.equal(got.length, 1, 'nothing arrives afterwards');
    });

    test(`${method} stops listening when its request fails`, async () => {
        const p = loadPreload();
        const call = p.api[method](...args, () => {});
        p.pending[0].reject(new Error('main process gone'));
        await assert.rejects(call, /main process gone/);
        assert.deepEqual(p.listening(), []);
    });
}

test('progress for another video is not passed on', async () => {
    for (const [method, args, channel] of [
        ['transcribeVideo', [VIDEO], 'whisper-event'], ['retranscribeVideo', [VIDEO], 'whisper-event'],
        ['translateSubtitles', [{ videoPath: VIDEO }], 'translate-progress'],
        ['uploadVideoFile', [VIDEO, {}], 'upload-progress'], ['uploadToPokkit', [VIDEO, 't'], 'upload-progress']
    ]) {
        const p = loadPreload();
        const got = [];
        const call = p.api[method](...args, (value) => got.push(value));
        p.emit(channel, { videoPath: 'C:/v/other.mp4', filePath: 'C:/v/other.mp4', pct: 9 });
        assert.deepEqual(got, [], method);
        p.pending[0].resolve({});
        await call;
    }
});

test('the calls that may be made without a callback still are', async () => {
    for (const [method, args, channel, event] of [
        ['cutRanges', [{}], 'cut-ranges-progress', 5], ['renderReel', [{}], 'render-reel-progress', { pct: 5 }],
        ['retranscribeVideo', [VIDEO], 'whisper-event', { videoPath: VIDEO }], ['uploadToPokkit', [VIDEO, 't'], 'upload-progress', { filePath: VIDEO, pct: 1 }]
    ]) {
        const p = loadPreload();
        const call = p.api[method](...args);
        assert.doesNotThrow(() => p.emit(channel, event), method);
        p.pending[0].resolve({ ok: 1 });
        assert.deepEqual(await call, { ok: 1 });
    }
});

test('batch cut reports files and percentages on their own channels', async () => {
    const p = loadPreload();
    const files = [];
    const pcts = [];
    const call = p.api.batchCutVideos({ jobs: [] }, (e) => files.push(e), (n) => pcts.push(n));
    assert.deepEqual(p.listening(), ['batch-cut-progress', 'batch-cut-progress-pct']);
    p.emit('batch-cut-progress', { index: 0, phase: 'start' });
    p.emit('batch-cut-progress-pct', 12);
    assert.deepEqual([files, pcts], [[{ index: 0, phase: 'start' }], [12]]);
    p.pending[0].resolve({ success: true });
    await call;
    assert.deepEqual(p.listening(), []);
});
