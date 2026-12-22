// Clips made by picking lines in the transcript: the plain highlight cut
// and the vertical short.
const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { getCancelEpoch, getH264Encoder, runFfmpeg, ffmpegFailure } = require('./ffmpeg-runner.cjs');
const { H264_ENCODE_ARGS } = require('./encode-output.cjs');
const { serveFile } = require('./file-serve.cjs');
const { createRemotionRunner, findRemotionDir } = require('./remotion-runner.cjs');

// Started on the first export, then kept warm: the server's webpack bundle and
// its Chromium cost far more on a cold start than they do to hold open.
let remotionRunner = null;
const reelRunner = () => (remotionRunner ||= createRemotionRunner());

// Called when the app quits, so the renderer's Chromium does not outlive it.
const stopReelRunner = () => remotionRunner?.stop();

function registerClipExport({ getMainWindow }) {
    // Cut the chosen ranges out of a video and join them into one clip —
    // "edit by picking lines in the transcript". Each range is extracted to a
    // temp file first because concat needs uniform streams, and a single
    // filter_complex over many inputs blows up on long videos.
    // Shared by the plain highlight cut and the vertical-short export, which
    // both start by joining the picked ranges into one clean file.
    const cutAndJoin = async ({ inputPath, ranges, outputPath, op, onProgress }) => {
        const epoch = getCancelEpoch(op);
        const encoder = await getH264Encoder();
        if (getCancelEpoch(op) !== epoch) {
            return { success: false, cancelled: true, error: 'Cancelled' };
        }

        const work = path.join(app.getPath('temp'), `revid-cut-${Date.now()}`);
        await fs.promises.mkdir(work, { recursive: true });
        const parts = [];
        const total = ranges.reduce((n, r) => n + (r.end - r.start), 0);
        let elapsed = 0;

        const sendProgress = (pct) => onProgress?.(Math.min(99, pct));

        try {
            for (const [i, r] of ranges.entries()) {
                if (getCancelEpoch(op) !== epoch) {
                    return { success: false, cancelled: true, error: 'Cancelled' };
                }
                const part = path.join(work, `part-${String(i).padStart(3, '0')}.mp4`);
                const dur = r.end - r.start;
                // Re-encoded, not stream-copied: parts must start on a real
                // frame or the join stutters at every seam.
                const r1 = await runFfmpeg({
                    op,
                    args: [
                        '-y', '-ss', String(r.start), '-i', inputPath, '-t', String(dur),
                        '-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2',
                        '-c:v', encoder, ...H264_ENCODE_ARGS[encoder],
                        '-c:a', 'aac', '-b:a', '192k',
                        '-avoid_negative_ts', 'make_zero',
                        '-progress', 'pipe:1', part
                    ],
                    totalUs: dur * 1_000_000
                });
                const failure = ffmpegFailure(r1);
                if (failure) return failure;
                parts.push(part);
                elapsed += dur;
                sendProgress(Math.round((elapsed / total) * 90));
            }

            if (parts.length === 1) {
                await fs.promises.copyFile(parts[0], outputPath);
            } else {
                const listFile = path.join(work, 'list.txt');
                await fs.promises.writeFile(
                    listFile,
                    parts.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
                    'utf8'
                );
                const r2 = await runFfmpeg({
                    op,
                    args: [
                        '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
                        '-c', 'copy', '-movflags', '+faststart',
                        '-progress', 'pipe:1', outputPath
                    ],
                    totalUs: total * 1_000_000
                });
                const failure = ffmpegFailure(r2);
                if (failure) return failure;
            }
            sendProgress(100);
            return { success: true, outputPath, clips: parts.length };
        } finally {
            try { await fs.promises.rm(work, { recursive: true, force: true }); } catch (e) { /* leave it */ }
        }
    };

    const validRanges = (ranges) => Array.isArray(ranges) && ranges.length > 0
        && ranges.every(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start);

    ipcMain.handle('cut-ranges', async (_event, params) => {
        const { inputPath, ranges, outputPath } = params;
        if (!inputPath || !validRanges(ranges)) {
            return { success: false, error: 'Nothing to cut' };
        }
        return cutAndJoin({
            inputPath, ranges, outputPath, op: 'cut-ranges',
            onProgress: (pct) => {
                if (getMainWindow() && !getMainWindow().isDestroyed()) {
                    getMainWindow().webContents.send('cut-ranges-progress', pct);
                }
            }
        });
    });

    // Vertical short: join the picked lines, then hand the result to the
    // Remotion compositor that already renders AutoReel's and plottr's shorts,
    // so a clip cut here looks like one cut there. ReVid supplies the footage
    // and the timings; the look belongs to that project.
    ipcMain.handle('render-reel', async (_event, params) => {
        const { inputPath, ranges, segments, style, topTitle, outputPath } = params || {};
        if (!inputPath || !validRanges(ranges)) {
            return { success: false, error: 'Nothing to cut' };
        }
        if (!Array.isArray(segments) || segments.length === 0) {
            return { success: false, error: 'No subtitles to burn' };
        }

        const report = (stage, pct) => {
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().webContents.send('render-reel-progress', { stage, pct });
            }
        };

        const work = path.join(app.getPath('temp'), `revid-reel-${Date.now()}`);
        await fs.promises.mkdir(work, { recursive: true });
        const joined = path.join(work, 'joined.mp4');
        const rendered = path.join(work, 'reel.mp4');
        let served = null;

        try {
            // Cutting is roughly the first half of the wait; rendering the rest.
            const cut = await cutAndJoin({
                inputPath, ranges, outputPath: joined, op: 'render-reel',
                onProgress: (pct) => report('cut', Math.round(pct * 0.4))
            });
            if (!cut.success) return cut;

            served = await serveFile(joined);
            const propsPath = path.join(work, 'props.json');
            const props = { videoUrl: served.url, segments, style };
            if (topTitle?.text) props.topTitle = topTitle;
            await fs.promises.writeFile(propsPath, JSON.stringify(props), 'utf8');

            report('render', 40);
            await reelRunner().render(
                { propsPath, output: rendered, composition: 'VideoWithSubs' },
                (pct) => report('render', 40 + Math.round(pct * 0.59))
            );

            // Across drives rename fails, so copy then drop the temp.
            await fs.promises.copyFile(rendered, outputPath);
            report('done', 100);
            return { success: true, outputPath };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            if (served) { try { await served.close(); } catch (e) { /* already down */ } }
            try { await fs.promises.rm(work, { recursive: true, force: true }); } catch (e) { /* leave it */ }
        }
    });

    ipcMain.handle('reel-renderer-status', () => ({
        available: Boolean(findRemotionDir()),
        dir: findRemotionDir()
    }));
}

module.exports = { registerClipExport, stopReelRunner };
