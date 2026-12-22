// Course pages: their login sessions, cover thumbnails, and downloading
// the video a page plays.
const { app, ipcMain, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { ffmpegPath, trackFfmpegProc, isCancelledFfmpegProc } = require('./ffmpeg-runner.cjs');

function registerTheaterMedia({ getMainWindow }) {
    // --- Theater Session Persistence ---

    ipcMain.handle('create-persistent-session', (event, platform) => {
        if (!platform || typeof platform !== 'string') {
            return { success: false, error: 'Invalid platform' };
        }
        const partitionName = `persist:theater-${platform}`;
        const { session } = require('electron');
        session.fromPartition(partitionName);
        return { success: true, partition: partitionName };
    });

    // --- Thumbnail Fetch + Cache ---

    const thumbnailDir = path.join(app.getPath('userData'), 'thumbnails');

    const ensureThumbnailDir = () => {
        if (!fs.existsSync(thumbnailDir)) {
            fs.mkdirSync(thumbnailDir, { recursive: true });
        }
    };

    // Clean thumbnails older than 30 days
    const cleanOldThumbnails = () => {
        try {
            if (!fs.existsSync(thumbnailDir)) return;
            const now = Date.now();
            const maxAge = 30 * 24 * 60 * 60 * 1000;
            const files = fs.readdirSync(thumbnailDir);
            for (const file of files) {
                const filePath = path.join(thumbnailDir, file);
                try {
                    const stat = fs.statSync(filePath);
                    if (now - stat.atimeMs > maxAge) {
                        fs.unlinkSync(filePath);
                    }
                } catch {}
            }
        } catch {}
    };

    // Thumbnail cleanup scans the cache dir synchronously — push it off the
    // startup critical path so the window/video appear sooner.
    setTimeout(cleanOldThumbnails, 8000);

    ipcMain.handle('fetch-thumbnail', async (_event, { url, courseId }) => {
        if (!url || !courseId) return { success: false, error: 'Missing url or courseId' };
        if (!/^https?:\/\//i.test(url)) return { success: false, error: 'Only http(s) URLs allowed' };
        // courseId names a file in the cache directory, so it has to be a plain
        // name. Ids are generated as `<timestamp>-<base36>`, but they also
        // arrive from the sync server, where "../.." would put the downloaded
        // bytes anywhere on disk.
        if (!/^[A-Za-z0-9_-]{1,96}$/.test(String(courseId))) {
            return { success: false, error: 'Invalid courseId' };
        }

        ensureThumbnailDir();

        // Check cache first
        const cachedPath = path.join(thumbnailDir, `${courseId}.jpg`);
        if (fs.existsSync(cachedPath)) {
            // Touch atime
            try {
                const now = new Date();
                fs.utimesSync(cachedPath, now, fs.statSync(cachedPath).mtime);
            } catch {}
            return { success: true, thumbnailPath: cachedPath };
        }

        try {
            // Fetch the page HTML and extract og:image
            const https = require('https');
            const http = require('http');

            const fetchUrl = (targetUrl) => new Promise((resolve, reject) => {
                const protocol = targetUrl.startsWith('https') ? https : http;
                const req = protocol.get(targetUrl, {
                    timeout: 10000,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                    }
                }, (res) => {
                    // Follow redirects
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        fetchUrl(res.headers.location).then(resolve).catch(reject);
                        return;
                    }
                    const chunks = [];
                    res.on('data', (chunk) => chunks.push(chunk));
                    res.on('end', () => resolve({
                        body: Buffer.concat(chunks),
                        contentType: res.headers['content-type'] || ''
                    }));
                });
                req.on('error', reject);
                req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
            });

            const { body, contentType } = await fetchUrl(url);

            let imageUrl = null;

            if (contentType.includes('text/html')) {
                const html = body.toString('utf-8').slice(0, 50000);
                const ogMatch = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i)
                    || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:image["']/i);
                if (ogMatch) {
                    imageUrl = ogMatch[1];
                }
            }

            if (!imageUrl) {
                return { success: false, error: 'No og:image found' };
            }

            // Download the image
            const { body: imgData } = await fetchUrl(imageUrl);
            fs.writeFileSync(cachedPath, imgData);

            return { success: true, thumbnailPath: cachedPath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });

    // Download video file (supports direct URLs and m3u8/HLS streams)
    ipcMain.handle('download-video', async (_event, { url, filename }) => {
        if (!url || !getMainWindow()) return { success: false, error: 'Missing url or window' };
        if (!/^https?:\/\//i.test(url)) return { success: false, error: 'Only http(s) URLs allowed' };

        const isHLS = url.includes('.m3u8');

        // Show save dialog - force mp4 extension for HLS
        const defaultFilename = isHLS
            ? (filename?.replace(/\.[^.]+$/, '.mp4') || 'video.mp4')
            : (filename || 'video.mp4');

        const result = await dialog.showSaveDialog(getMainWindow(), {
            defaultPath: defaultFilename,
            filters: [
                { name: 'Video', extensions: ['mp4', 'webm', 'mkv', 'avi'] },
                { name: 'All Files', extensions: ['*'] }
            ]
        });

        if (result.canceled || !result.filePath) {
            return { success: false, canceled: true };
        }

        const savePath = result.filePath;

        // Use ffmpeg for HLS/m3u8 streams
        if (isHLS) {
            return new Promise((resolve) => {
                const args = [
                    '-y',
                    '-i', url,
                    '-c', 'copy',
                    '-bsf:a', 'aac_adtstoasc',
                    '-progress', 'pipe:1',
                    savePath
                ];

                const proc = spawn(ffmpegPath, args);
                trackFfmpegProc('download-video', proc);
                let duration = 0;

                proc.stderr.on('data', (data) => {
                    const str = data.toString();
                    // Try to extract duration from stderr
                    const durMatch = str.match(/Duration:\s*(\d+):(\d+):(\d+)/);
                    if (durMatch) {
                        duration = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseInt(durMatch[3]);
                    }
                });

                proc.stdout.on('data', (data) => {
                    const str = data.toString();
                    const timeMatch = str.match(/out_time_us=(\d+)/);
                    if (timeMatch && duration > 0 && getMainWindow()) {
                        const currentTime = parseInt(timeMatch[1]) / 1000000;
                        const progress = Math.min(99, Math.round((currentTime / duration) * 100));
                        getMainWindow().webContents.send('download-progress', { progress });
                    }
                });

                proc.on('close', (code) => {
                    if (isCancelledFfmpegProc(proc)) {
                        fs.unlink(savePath, () => {});
                        resolve({ success: false, cancelled: true, error: 'Cancelled' });
                    } else if (code === 0) {
                        getMainWindow()?.webContents.send('download-progress', { progress: 100 });
                        resolve({ success: true, filePath: savePath });
                    } else {
                        fs.unlink(savePath, () => {});
                        resolve({ success: false, error: `ffmpeg exited with code ${code}` });
                    }
                });

                proc.on('error', (err) => {
                    fs.unlink(savePath, () => {});
                    resolve({ success: false, error: err.message });
                });
            });
        }

        // Direct download for non-HLS URLs
        return new Promise((resolve) => {
            const https = require('https');
            const http = require('http');
            const fileStream = fs.createWriteStream(savePath);

            const fetchWithRedirect = (targetUrl, redirectCount = 0) => {
                if (redirectCount > 5) {
                    resolve({ success: false, error: 'Too many redirects' });
                    return;
                }

                const protocol = targetUrl.startsWith('https') ? https : http;
                const req = protocol.get(targetUrl, {
                    timeout: 30000,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
                    }
                }, (res) => {
                    // Handle redirects
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        let redirectUrl = res.headers.location;
                        if (!redirectUrl.startsWith('http')) {
                            const urlObj = new URL(targetUrl);
                            redirectUrl = `${urlObj.protocol}//${urlObj.host}${redirectUrl}`;
                        }
                        fetchWithRedirect(redirectUrl, redirectCount + 1);
                        return;
                    }

                    if (res.statusCode !== 200) {
                        resolve({ success: false, error: `HTTP ${res.statusCode}` });
                        return;
                    }

                    const totalSize = parseInt(res.headers['content-length'], 10) || 0;
                    let downloadedSize = 0;

                    res.on('data', (chunk) => {
                        downloadedSize += chunk.length;
                        if (totalSize > 0 && getMainWindow()) {
                            const progress = Math.round((downloadedSize / totalSize) * 100);
                            getMainWindow().webContents.send('download-progress', { progress, downloaded: downloadedSize, total: totalSize });
                        }
                    });

                    res.pipe(fileStream);

                    fileStream.on('finish', () => {
                        fileStream.close();
                        resolve({ success: true, filePath: savePath });
                    });

                    fileStream.on('error', (err) => {
                        fs.unlink(savePath, () => {});
                        resolve({ success: false, error: err.message });
                    });
                });

                req.on('error', (err) => {
                    fs.unlink(savePath, () => {});
                    resolve({ success: false, error: err.message });
                });

                req.on('timeout', () => {
                    req.destroy();
                    fs.unlink(savePath, () => {});
                    resolve({ success: false, error: 'Download timeout' });
                });
            };

            fetchWithRedirect(url);
        });
    });

    ipcMain.handle('clear-session', async (event, platform) => {
        if (!platform || typeof platform !== 'string') {
            return { success: false, error: 'Invalid platform' };
        }
        try {
            const { session } = require('electron');
            const partitionName = `persist:theater-${platform}`;
            const ses = session.fromPartition(partitionName);
            await ses.clearStorageData();
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        }
    });
}

module.exports = { registerTheaterMedia };
