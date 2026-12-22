// Asking the user for a file or a folder, and file sizes for sorting.
const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

function registerFilePickers({ getMainWindow }) {
    // Batched file stats for sorting — replaces per-file synchronous stat calls.
    // Chunked so a huge folder doesn't burst thousands of concurrent handles.
    ipcMain.handle('get-file-stats', async (_event, filePaths) => {
        if (!Array.isArray(filePaths)) return { success: false, error: 'Expected an array of paths' };
        const stats = {};
        const CHUNK = 100;
        for (let i = 0; i < filePaths.length; i += CHUNK) {
            await Promise.all(filePaths.slice(i, i + CHUNK).map(async (p) => {
                try {
                    const s = await fs.promises.stat(p);
                    stats[p] = { size: s.size, mtimeMs: s.mtimeMs };
                } catch (e) {
                    stats[p] = { size: 0, mtimeMs: 0 };
                }
            }));
        }
        return { success: true, stats };
    });

    // Open file dialog for video
    ipcMain.handle('open-video', async () => {
        if (!getMainWindow()) return null;
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openFile'],
            filters: [{ name: 'Video', extensions: ['mp4', 'webm', 'mov', 'avi', 'mkv'] }]
        });
        if (result.canceled || !result.filePaths.length) return null;
        return result.filePaths[0];
    });

    // Open directory dialog
    ipcMain.handle('select-directory', async () => {
        if (!getMainWindow()) return null;
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openDirectory']
        });
        if (result.canceled) return null;
        return result.filePaths[0];
    });

    // Show save dialog for video
    ipcMain.handle('show-save-dialog', async (_event, defaultPath) => {
        if (!getMainWindow()) return { canceled: true };
        return await dialog.showSaveDialog(getMainWindow(), {
            defaultPath,
            filters: [{ name: 'MP4 Video', extensions: ['mp4'] }]
        });
    });

    // Start native file drag
    ipcMain.on('start-drag', (event, filePath) => {
        try {
            event.sender.startDrag({
                file: filePath,
                icon: path.join(__dirname, '../revid.png')
            });
        } catch {}
    });

    // Select output directory
    ipcMain.handle('select-output-directory', async () => {
        if (!getMainWindow()) return null;
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openDirectory', 'createDirectory']
        });
        if (result.canceled) return null;
        return result.filePaths[0];
    });
}

module.exports = { registerFilePickers };
