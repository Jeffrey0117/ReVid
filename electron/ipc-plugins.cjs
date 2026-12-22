// Plugins: list, switch on and off, install from a folder, remove.
const { ipcMain, dialog, shell } = require('electron');
const pluginHost = require('./plugin-host.cjs');

function registerPlugins({ getMainWindow }) {
    // --- Plugins ---

    ipcMain.handle('plugins-list', () => {
        try {
            return { success: true, plugins: pluginHost.listPlugins(), dir: pluginHost.pluginsDir() };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('plugin-set-enabled', (_event, { id, enabled }) => ({
        success: pluginHost.setPluginEnabled(id, Boolean(enabled))
    }));

    ipcMain.handle('plugin-install', async () => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const picked = await dialog.showOpenDialog(getMainWindow(), {
            title: 'Select a plugin folder',
            properties: ['openDirectory']
        });
        if (picked.canceled || !picked.filePaths[0]) return { success: false, canceled: true };
        return pluginHost.installPluginFromFolder(picked.filePaths[0]);
    });

    ipcMain.handle('plugin-uninstall', (_event, { id }) => pluginHost.uninstallPlugin(id));

    ipcMain.handle('plugins-open-folder', () => {
        shell.openPath(pluginHost.pluginsDir());
        return { success: true };
    });
}

module.exports = { registerPlugins };
