// Sending a video file somewhere: the user's own upload API, or pokkit.
const { ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');

function registerUpload({ getMainWindow }) {
    // --- Upload Video File ---

    ipcMain.handle('upload-video-file', async (_event, { filePath, config }) => {
        try {
            const https = require('https');
            const http = require('http');
            const { URL } = require('url');

            const apiUrl = new URL(config.apiUrl);
            const isHttps = apiUrl.protocol === 'https:';
            const transport = isHttps ? https : http;

            const fileSize = fs.statSync(filePath).size;
            const fileName = path.basename(filePath);
            const boundary = `----ReVidBoundary${Date.now()}`;

            // Build multipart body parts
            const headerPart = Buffer.from(
                `--${boundary}\r\n` +
                `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
                `Content-Type: video/mp4\r\n\r\n`
            );
            const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`);
            const totalSize = headerPart.length + fileSize + footerPart.length;

            const headers = {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': totalSize,
            };

            // Auth headers
            if (config.authType === 'bearer' && config.authToken) {
                headers['Authorization'] = `Bearer ${config.authToken}`;
            } else if (config.authType === 'apikey' && config.authToken) {
                headers['X-API-Key'] = config.authToken;
            }

            // Custom headers
            if (config.customHeaders) {
                try {
                    const custom = typeof config.customHeaders === 'string'
                        ? JSON.parse(config.customHeaders)
                        : config.customHeaders;
                    Object.assign(headers, custom);
                } catch {}
            }

            return new Promise((resolve) => {
                const req = transport.request({
                    hostname: apiUrl.hostname,
                    port: apiUrl.port || (isHttps ? 443 : 80),
                    path: apiUrl.pathname + apiUrl.search,
                    method: 'POST',
                    headers,
                    timeout: 300000,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (chunk) => chunks.push(chunk));
                    res.on('end', () => {
                        try {
                            const body = Buffer.concat(chunks).toString('utf-8');
                            const json = JSON.parse(body);
                            resolve({ success: true, data: json });
                        } catch (e) {
                            resolve({ success: false, error: `Invalid response: ${e.message}` });
                        }
                    });
                });

                req.on('error', (e) => {
                    resolve({ success: false, error: e.message });
                });

                req.on('timeout', () => {
                    req.destroy();
                    resolve({ success: false, error: 'Upload timeout' });
                });

                // Write multipart body with progress tracking
                req.write(headerPart);

                const readStream = fs.createReadStream(filePath);
                let uploaded = 0;

                readStream.on('data', (chunk) => {
                    req.write(chunk);
                    uploaded += chunk.length;
                    if (getMainWindow() && !getMainWindow().isDestroyed()) {
                        const pct = Math.round((uploaded / fileSize) * 100);
                        getMainWindow().webContents.send('upload-progress', { filePath, pct });
                    }
                });

                readStream.on('end', () => {
                    req.write(footerPart);
                    req.end();
                });

                readStream.on('error', (e) => {
                    req.destroy();
                    resolve({ success: false, error: e.message });
                });
            });
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Upload a file to the user's pokkit account (login-gated). Streams from disk like
    // upload-video-file (no memory blowup for big videos), authenticates with the LetMeUse
    // Bearer token, then builds the public pokkit URL from the returned entry id.
    ipcMain.handle('upload-to-pokkit', async (_event, { filePath, token }) => {
        if (!token) return { success: false, error: 'not logged in' };
        try {
            const https = require('https');
            const POKKIT_BASE = 'https://pokkit.isnowfriend.com';
            const fileSize = fs.statSync(filePath).size;
            const fileName = path.basename(filePath);
            const boundary = `----ReVidPokkit${Date.now()}`;
            const headerPart = Buffer.from(
                `--${boundary}\r\n` +
                `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
                `Content-Type: video/mp4\r\n\r\n`
            );
            const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`);
            const totalSize = headerPart.length + fileSize + footerPart.length;

            return new Promise((resolve) => {
                const req = https.request(`${POKKIT_BASE}/upload`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': `multipart/form-data; boundary=${boundary}`,
                        'Content-Length': totalSize,
                        'Authorization': `Bearer ${token}`,
                    },
                    timeout: 600000,
                }, (res) => {
                    const chunks = [];
                    res.on('data', (c) => chunks.push(c));
                    res.on('end', () => {
                        const body = Buffer.concat(chunks).toString('utf-8');
                        if (res.statusCode === 401) return resolve({ success: false, error: 'unauthorized' });
                        if (res.statusCode >= 400) return resolve({ success: false, error: `HTTP ${res.statusCode}: ${body.slice(0, 120)}` });
                        try {
                            const json = JSON.parse(body);
                            if (!json.id) return resolve({ success: false, error: 'no id in upload response' });
                            resolve({ success: true, data: { url: `${POKKIT_BASE}/photos/${json.id}/video.mp4`, id: json.id } });
                        } catch (e) {
                            resolve({ success: false, error: `Invalid response: ${e.message}` });
                        }
                    });
                });
                req.on('error', (e) => resolve({ success: false, error: e.message }));
                req.on('timeout', () => { req.destroy(); resolve({ success: false, error: 'Upload timeout' }); });
                req.write(headerPart);
                const rs = fs.createReadStream(filePath);
                let uploaded = 0;
                rs.on('data', (chunk) => {
                    req.write(chunk);
                    uploaded += chunk.length;
                    if (getMainWindow() && !getMainWindow().isDestroyed()) {
                        getMainWindow().webContents.send('upload-progress', { filePath, pct: Math.round((uploaded / fileSize) * 100) });
                    }
                });
                rs.on('end', () => { req.write(footerPart); req.end(); });
                rs.on('error', (e) => { req.destroy(); resolve({ success: false, error: e.message }); });
            });
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    ipcMain.handle('select-video-for-upload', async () => {
        if (!getMainWindow()) return { success: false, error: 'No window' };
        const result = await dialog.showOpenDialog(getMainWindow(), {
            properties: ['openFile', 'multiSelections'],
            filters: [
                { name: 'Video', extensions: ['mp4', 'webm', 'mov', 'avi', 'mkv'] }
            ]
        });
        if (result.canceled || !result.filePaths.length) {
            return { success: false, canceled: true };
        }
        return { success: true, filePaths: result.filePaths };
    });
}

module.exports = { registerUpload };
