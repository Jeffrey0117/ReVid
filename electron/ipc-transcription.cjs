// Subtitles: transcribing with whisper (one queue for the whole app),
// reading and exporting them, following a folder, and translating.
const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { getCancelEpoch } = require('./ffmpeg-runner.cjs');
const {
    getWhisperStatus, ensureWhisper, transcribeVideo, cachedSubtitlePath, DEFAULT_MODEL
} = require('./whisper-runner.cjs');
const { translateLines } = require('./translator.cjs');
const { createWhisperQueue } = require('./whisper-queue.cjs');
const library = require('./library-file.cjs');
const { looksLikeSeason } = require('./season-folder.cjs');
const srt = require('./srt.cjs');

function registerTranscription({ getMainWindow }) {
    // --- Whisper auto-subtitles ---

    ipcMain.handle('whisper-status', () => {
        try {
            return { success: true, ...getWhisperStatus(DEFAULT_MODEL) };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // One-time download of the whisper binary + model, with progress events.
    let whisperSetupRunning = false;
    ipcMain.handle('whisper-setup', async (_event, params = {}) => {
        if (whisperSetupRunning) return { success: false, error: 'Setup already running' };
        whisperSetupRunning = true;
        try {
            const status = await ensureWhisper(
                { flavor: params.flavor || 'cuda', model: DEFAULT_MODEL },
                (p) => {
                    if (getMainWindow() && !getMainWindow().isDestroyed()) {
                        getMainWindow().webContents.send('whisper-setup-progress', p);
                    }
                }
            );
            return { success: true, ...status };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            whisperSetupRunning = false;
        }
    });

    // Transcription is serialised through one queue: whisper saturates the
    // machine, and the video being watched must not wait behind a folder sweep.
    const subtitlesExist = (videoPath) => {
        const base = videoPath.replace(/\.[^.]+$/, '');
        return Boolean(library.getSubtitles(videoPath))
            || fs.existsSync(`${base}.srt`)
            || fs.existsSync(`${base}.vtt`)
            || fs.existsSync(cachedSubtitlePath(videoPath, '.srt'));
    };

    const sendWhisper = (videoPath, payload) => {
        if (getMainWindow() && !getMainWindow().isDestroyed()) {
            getMainWindow().webContents.send('whisper-event', { videoPath, ...payload });
        }
    };

    const whisperQueue = createWhisperQueue({
        hasSubtitles: subtitlesExist,
        onEvent: (e) => {
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().webContents.send('whisper-queue', e);
            }
        },
        runJob: async (videoPath) => {
            const status = getWhisperStatus(DEFAULT_MODEL);
            if (!status.binaryReady || !status.modelReady) {
                return { success: false, notReady: true, error: 'Whisper not set up' };
            }
            const epoch = getCancelEpoch('whisper');
            sendWhisper(videoPath, { type: 'start' });
            const result = await transcribeVideo(
                {
                    videoPath,
                    exePath: status.exePath,
                    fallbackExePath: status.fallbackExePath,
                    modelPath: status.modelPath,
                    op: 'whisper'
                },
                {
                    onCue: (cue) => sendWhisper(videoPath, { type: 'cue', cue }),
                    onProgress: (pct) => sendWhisper(videoPath, { type: 'progress', pct })
                }
            );
            // Cancelled: only discard the .srt if the run did NOT finish. A
            // completed transcription is valid work and must survive a cancel
            // that merely raced the finish — deleting it silently redoes
            // minutes of work on the next open.
            if (getCancelEpoch('whisper') !== epoch && !result.success) {
                const base = videoPath.replace(/\.[^.]+$/, '');
                try { await fs.promises.unlink(`${base}.srt`); } catch (e) { /* none */ }
                return { success: false, cancelled: true, error: 'Cancelled' };
            }
            sendWhisper(videoPath, {
                type: 'done', success: result.success, error: result.error
            });
            return result;
        }
    });

    ipcMain.handle('transcribe-video', async (_event, { videoPath }) => {
        if (!videoPath || !fs.existsSync(videoPath)) {
            return { success: false, error: 'File not found' };
        }
        if (subtitlesExist(videoPath)) {
            return { success: true, skipped: true };
        }
        const status = getWhisperStatus(DEFAULT_MODEL);
        if (!status.binaryReady || !status.modelReady) {
            return { success: false, notReady: true, error: 'Whisper not set up' };
        }
        // The video on screen outranks anything queued by the folder sweep.
        const pending = whisperQueue.enqueue(videoPath, 0);
        return pending ? await pending : { success: true, skipped: true };
    });

    // Background-transcribe every video in the open folder that has no
    // subtitles yet, so the library fills in while the user watches.
    // Read whatever this video's subtitles are, wherever they live. The
    // folder library is the store; sidecars are still honoured because a user
    // may have brought their own, and the cache covers unwritable folders.
    // Chapter markers. They are folded into the library when a folder is
    // opened, so by the time anything asks there is nothing left to parse.
    ipcMain.handle('read-chapters', (_event, { videoPath }) => {
        if (!videoPath) return { success: true, chapters: null };
        return { success: true, chapters: library.getChapters(videoPath) };
    });

    ipcMain.handle('read-subtitles', (_event, { videoPath }) => {
        if (!videoPath) return { success: true, cues: null };
        const fromLibrary = library.getSubtitles(videoPath);
        if (fromLibrary) return { success: true, cues: fromLibrary, from: 'library' };

        const base = videoPath.replace(/\.[^.]+$/, '');
        for (const candidate of [`${base}.srt`, cachedSubtitlePath(videoPath, '.srt')]) {
            try {
                const cues = srt.parse(fs.readFileSync(candidate, 'utf8'));
                if (!cues.length) continue;
                let zh = null;
                const zhPath = candidate.replace(/\.srt$/, '.zh.srt');
                try { zh = srt.parse(fs.readFileSync(zhPath, 'utf8')); } catch (e) { /* none */ }
                const merged = zh && zh.length === cues.length
                    ? cues.map((c, i) => ({ ...c, zh: zh[i].text }))
                    : cues;
                return { success: true, cues: merged, from: 'sidecar' };
            } catch (e) { /* try the next place */ }
        }
        return { success: true, cues: null };
    });

    // Write .srt files on request — for other players, or to hand to someone.
    ipcMain.handle('export-srt', async (_event, { videoPath, translated }) => {
        const cues = library.getSubtitles(videoPath);
        if (!cues?.length) return { success: false, error: 'No subtitles' };
        const base = videoPath.replace(/\.[^.]+$/, '');
        const written = [];
        try {
            await fs.promises.writeFile(`${base}.srt`, srt.serialize(cues, 'text'), 'utf8');
            written.push(`${base}.srt`);
            if (translated && cues.some(c => c.zh)) {
                await fs.promises.writeFile(`${base}.zh.srt`, srt.serialize(cues, 'zh'), 'utf8');
                written.push(`${base}.zh.srt`);
            }
        } catch (e) {
            return { success: false, error: e.message };
        }
        return { success: true, written };
    });

    ipcMain.handle('ensure-library', (_event, { folder }) => library.ensureLibrary(folder));

    // Folders swept at least once, so the work survives a restart. The queue
    // itself lives in memory: without this, every relaunch threw away
    // everything still pending and only whatever folder was open next got
    // picked up again. A season nobody happened to open stayed at zero.
    const sweptFile = () => path.join(app.getPath('userData'), 'transcribe-folders.json');
    const readSwept = () => {
        try { return JSON.parse(fs.readFileSync(sweptFile(), 'utf8')).folders || []; } catch (e) { return []; }
    };
    const rememberSwept = (folder) => {
        const all = new Set(readSwept());
        all.add(folder);
        try {
            fs.writeFileSync(sweptFile(), JSON.stringify({ folders: [...all] }), 'utf8');
        } catch (e) { /* a sweep that cannot be remembered still runs now */ }
    };

    const videosIn = (dir) => {
        try {
            return fs.readdirSync(dir)
                .filter(n => /\.(mp4|webm|mov|avi|mkv|m4v)$/i.test(n))
                .map(n => path.join(dir, n));
        } catch (e) {
            return [];
        }
    };

    // The folder, then every season beside it. Opening one season used to
    // queue only that season, so the rest of a show was never transcribed
    // unless it was visited by hand.
    const sweepFolder = (folder, { withSiblings = true } = {}) => {
        if (!library.getFollow(folder)) return { added: 0, skipped: 'not-followed' };
        let added = whisperQueue.enqueueFolder(videosIn(folder), 1 /* LOW */);
        rememberSwept(folder);

        // Only between seasons. The fan-out assumes this folder sits inside a
        // show folder; when it does not, "every folder beside this one" is the
        // user's home directory — opening one clip in Videos\ swept Downloads\
        // and queued 194 unrelated files, permanently, because the swept list
        // is replayed on every launch.
        if (withSiblings && looksLikeSeason(path.basename(folder))) {
            const parent = path.dirname(folder);
            let siblings = [];
            try {
                siblings = fs.readdirSync(parent, { withFileTypes: true })
                    .filter(d => d.isDirectory() && looksLikeSeason(d.name))
                    .map(d => path.join(parent, d.name))
                    .filter(d => d !== folder);
            } catch (e) { /* no parent to read */ }

            for (const dir of siblings) {
                const files = videosIn(dir);
                if (files.length === 0 || !library.getFollow(dir)) continue;
                added += whisperQueue.enqueueFolder(files, 2 /* IDLE */);
                rememberSwept(dir);
            }
        }
        return { added };
    };

    ipcMain.handle('queue-folder-transcriptions', async (_event, { videoPaths }) => {
        if (!Array.isArray(videoPaths) || videoPaths.length === 0) {
            return { success: false, error: 'No files' };
        }
        const folder = path.dirname(videoPaths[0]);
        const status = getWhisperStatus(DEFAULT_MODEL);
        if (!status.binaryReady || !status.modelReady) {
            return { success: false, notReady: true, error: 'Whisper not set up' };
        }
        const r = sweepFolder(folder);
        return { success: true, ...r, ...whisperQueue.status() };
    });

    // Pick the library back up where the last run left off.
    const resumeSweeps = () => {
        const status = getWhisperStatus(DEFAULT_MODEL);
        if (!status.binaryReady || !status.modelReady) return;
        let added = 0;
        for (const dir of readSwept()) {
            if (!fs.existsSync(dir) || !library.getFollow(dir)) continue;
            added += whisperQueue.enqueueFolder(videosIn(dir), 2 /* IDLE */);
        }
        if (added > 0) console.log(`[whisper] resumed: ${added} episodes still to transcribe`);
    };
    setTimeout(resumeSweeps, 8000);

    // Following a folder: subtitles for the whole thing, filled in while the
    // machine is otherwise idle. Turning it off also drops what is waiting.
    ipcMain.handle('set-folder-follow', (_event, { folder, on } = {}) => {
        if (!folder) return { success: false, error: 'No folder' };
        const r = library.setFollow(folder, on);
        if (!on) whisperQueue.clearPending();
        return { ...r, follow: Boolean(on) };
    });

    ipcMain.handle('get-folder-follow', (_event, { folder } = {}) => ({
        success: true,
        follow: folder ? library.getFollow(folder) : false
    }));

    ipcMain.handle('clear-transcription-queue', () => {
        whisperQueue.clearPending();
        return { success: true };
    });

    // Throw away a video's subtitles and transcribe it again — for when the
    // existing ones are wrong (bad timing, wrong language, a bad model).
    ipcMain.handle('retranscribe-video', async (_event, { videoPath, alsoTranslation = true }) => {
        if (!videoPath || !fs.existsSync(videoPath)) {
            return { success: false, error: 'File not found' };
        }
        library.clearSubtitles(videoPath, { alsoTranslation });
        const base = videoPath.replace(/\.[^.]+$/, '');
        const targets = [`${base}.srt`, cachedSubtitlePath(videoPath, '.srt')];
        if (alsoTranslation) {
            targets.push(`${base}.zh.srt`, cachedSubtitlePath(videoPath, '.zh.srt'));
        }
        for (const p of targets) {
            try { await fs.promises.unlink(p); } catch (e) { /* absent */ }
        }
        const pending = whisperQueue.enqueue(videoPath, 0);
        return pending ? await pending : { success: true, skipped: true };
    });

    // Translate a cue list and persist it as a <video>.zh.srt sidecar, so the
    // work is done once per video. Cancellable by starting another request.
    let translateToken = 0;
    ipcMain.handle('translate-subtitles', async (_event, params) => {
        const { videoPath, cues, engine, apiKey, model } = params;
        if (!Array.isArray(cues) || cues.length === 0) {
            return { success: false, error: 'No subtitles to translate' };
        }
        if (engine === 'gemini' && !apiKey) {
            return { success: false, needsKey: true, error: 'Gemini API key not set' };
        }

        const token = ++translateToken;
        const result = await translateLines(
            cues.map(c => c.text),
            { engine, apiKey, model },
            (pct) => {
                if (token !== translateToken) return;
                if (getMainWindow() && !getMainWindow().isDestroyed()) {
                    getMainWindow().webContents.send('translate-progress', { videoPath, pct });
                }
            }
        );
        if (token !== translateToken) return { success: false, cancelled: true, error: 'Superseded' };
        if (!result.success) return result;

        // The translation belongs alongside the line it translates, in the
        // folder's library, not in a second file.
        const stored = library.setTranslation(videoPath, result.translations);
        if (stored.success) return { success: true, translations: result.translations };

        // Folder not writable — keep it in the cache so it isn't redone.
        try {
            const body = srt.serialize(
                cues.map((c, i) => ({ ...c, zh: result.translations[i] })), 'zh'
            );
            await fs.promises.writeFile(cachedSubtitlePath(videoPath, '.zh.srt'), body, 'utf8');
            return { success: true, translations: result.translations, cached: true };
        } catch (e2) {
            return { success: true, translations: result.translations, saveError: stored.error };
        }
    });
}

module.exports = { registerTranscription };
