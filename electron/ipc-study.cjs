// Study helpers: the offline dictionary, corrected subtitles, and writing
// the files an export produces.
const { ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const dictionary = require('./dictionary.cjs');
const library = require('./library-file.cjs');
const srt = require('./srt.cjs');
const { cachedSubtitlePath } = require('./whisper-runner.cjs');

function registerStudyTools({ getMainWindow }) {
    // --- Offline dictionary (ECDICT) ---

    ipcMain.handle('dict-lookup', (_event, { word }) => {
        try {
            return { success: true, entry: dictionary.lookup(word) };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Difficult words for a batch of lines, keyed by line index so the
    // renderer can highlight without a round-trip per word.
    ipcMain.handle('dict-mark-difficult', (_event, { lines, options }) => {
        try {
            const result = {};
            (lines || []).forEach((text, i) => {
                const hits = dictionary.markDifficult(text || '', options || {});
                if (hits.length) {
                    result[i] = hits.map(h => ({ word: h.word, base: h.base, start: h.start, end: h.end }));
                }
            });
            return { success: true, marks: result };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('dict-word-bank', (_event, { cues, options }) => {
        try {
            return { success: true, words: dictionary.buildWordBank(cues || [], options || {}) };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Write a PDF the renderer produced. react-pdf runs there (it is ESM and
    // its browser build fetches fonts over http), so main only persists the
    // bytes and shows the save dialog.
    ipcMain.handle('save-pdf', async (_event, { data, defaultName }) => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const picked = await dialog.showSaveDialog(getMainWindow(), {
            defaultPath: defaultName || 'revid-export.pdf',
            filters: [{ name: 'PDF', extensions: ['pdf'] }]
        });
        if (picked.canceled || !picked.filePath) return { success: false, canceled: true };
        try {
            await fs.promises.writeFile(picked.filePath, Buffer.from(data));
            return { success: true, path: picked.filePath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Overwrite a video's subtitles after the user corrects them. Whisper
    // mishears names and jargon, and a wrong transcript poisons the
    // translation, the word list and every export built from it.
    ipcMain.handle('save-subtitles', async (_event, { videoPath, cues }) => {
        if (!videoPath || !Array.isArray(cues) || cues.length === 0) {
            return { success: false, error: 'Nothing to save' };
        }
        const stored = library.setSubtitles(videoPath, cues);
        if (stored.success) return stored;
        try {
            const body = srt.serialize(cues, 'text');
            const cached = cachedSubtitlePath(videoPath, '.srt');
            await fs.promises.writeFile(cached, body, 'utf8');
            return { success: true, path: cached, cached: true };
        } catch (e) {
            return { success: false, error: stored.error };
        }
    });

    // Generic byte writer for exports that aren't PDFs (word list CSV).
    ipcMain.handle('save-text-file', async (_event, { data, defaultName }) => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const ext = path.extname(defaultName || '').replace('.', '') || 'txt';
        const picked = await dialog.showSaveDialog(getMainWindow(), {
            defaultPath: defaultName || 'export.txt',
            filters: [{ name: ext.toUpperCase(), extensions: [ext] }]
        });
        if (picked.canceled || !picked.filePath) return { success: false, canceled: true };
        try {
            await fs.promises.writeFile(picked.filePath, Buffer.from(data));
            return { success: true, path: picked.filePath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('open-path', (_event, { target }) => {
        shell.showItemInFolder(target);
        return { success: true };
    });
}

module.exports = { registerStudyTools };
