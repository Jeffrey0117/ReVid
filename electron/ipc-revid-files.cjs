// .revid files and theater backups: reading, writing and picking them.
const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

function registerRevidFiles({ getMainWindow }) {
    // --- .revid File Handlers ---

    ipcMain.handle('write-revid-file', async (_event, { filePath, data }) => {
        try {
            fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('write-revid-files-batch', async (_event, { dirPath, files }) => {
        try {
            if (!fs.existsSync(dirPath)) {
                fs.mkdirSync(dirPath, { recursive: true });
            }
            let written = 0;
            for (const file of files) {
                const fullPath = path.join(dirPath, file.fileName);
                fs.writeFileSync(fullPath, JSON.stringify(file.data, null, 2), 'utf-8');
                written++;
            }
            return { success: true, count: written };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('read-revid-file', async (_event, filePath) => {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            const data = JSON.parse(content);
            return { success: true, data };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('select-revid-file', async () => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openFile', 'multiSelections'],
            filters: [
                { name: 'ReVid Files', extensions: ['revid'] },
                { name: 'JSON Backup', extensions: ['json'] },
                { name: 'All Files', extensions: ['*'] }
            ]
        });
        if (result.canceled || !result.filePaths.length) {
            return { success: false, canceled: true };
        }
        return { success: true, filePaths: result.filePaths };
    });

    ipcMain.handle('save-revid-file-dialog', async (_event, defaultName) => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const result = await dialog.showSaveDialog(getMainWindow(), {
            defaultPath: defaultName || 'video.revid',
            filters: [
                { name: 'ReVid File', extensions: ['revid'] }
            ]
        });
        if (result.canceled) {
            return { success: false, canceled: true };
        }
        return { success: true, filePath: result.filePath };
    });

    ipcMain.handle('export-theater-data', async (_event, { data, defaultName }) => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const result = await dialog.showSaveDialog(getMainWindow(), {
            defaultPath: defaultName || 'revid-backup.json',
            filters: [
                { name: 'JSON Backup', extensions: ['json'] }
            ]
        });
        if (result.canceled) {
            return { success: false, canceled: true };
        }
        try {
            fs.writeFileSync(result.filePath, JSON.stringify(data, null, 2), 'utf-8');
            return { success: true, filePath: result.filePath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('import-theater-data', async () => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openFile'],
            filters: [
                { name: 'JSON Backup', extensions: ['json'] },
                { name: 'All Files', extensions: ['*'] }
            ]
        });
        if (result.canceled || !result.filePaths.length) {
            return { success: false, canceled: true };
        }
        try {
            const content = fs.readFileSync(result.filePaths[0], 'utf-8');
            const data = JSON.parse(content);
            return { success: true, data };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });
}

module.exports = { registerRevidFiles };
