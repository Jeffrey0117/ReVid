// The single-video tools: screenshots, GIF, compress, audio, speed, join,
// and crop/trim. Each builds one ffmpeg command and runs it.
const { app, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const { cancelFfmpegJobs, getCancelEpoch, getH264Encoder, runFfmpeg, fileSizeOrZero, ffmpegFailure } = require('./ffmpeg-runner.cjs');
const { replaceOriginalFile, H264_ENCODE_ARGS } = require('./encode-output.cjs');

function registerVideoTools({ getMainWindow }) {
    // Cancel every running job of one operation (renderer calls this when a
    // tool dialog closes mid-encode).
    ipcMain.handle('cancel-ffmpeg', (_event, op) => {
        return { success: true, cancelled: cancelFfmpegJobs(op) };
    });

    // Extract screenshots from video at intervals
    ipcMain.handle('extract-screenshots', async (_event, params) => {
        const { inputPath, outputDir, interval, format, totalDuration } = params;
        const ext = format === 'png' ? 'png' : 'jpg';
        const baseName = path.basename(inputPath, path.extname(inputPath));
        const outputPattern = path.join(outputDir, `${baseName}_%04d.${ext}`);

        const args = ['-y', '-i', inputPath, '-vf', `fps=1/${interval}`];
        if (ext === 'png') {
            args.push('-compression_level', '3');
        } else {
            args.push('-q:v', '2');
        }
        args.push('-progress', 'pipe:1', outputPattern);

        const startedAt = Date.now() - 2000; // small margin for fs mtime rounding
        const r = await runFfmpeg({
            op: 'extract-screenshots',
            args,
            progressChannel: 'screenshot-progress',
            totalUs: (totalDuration || 1) * 1_000_000
        });

        // Count only files this run produced, not leftovers from earlier runs
        let count = 0;
        try {
            count = fs.readdirSync(outputDir).filter((f) => {
                if (!f.startsWith(baseName + '_') || !f.endsWith(`.${ext}`)) return false;
                try {
                    return fs.statSync(path.join(outputDir, f)).mtimeMs >= startedAt;
                } catch (e) {
                    return false;
                }
            }).length;
        } catch (e) {
            // output dir unreadable — report zero
        }

        const failure = ffmpegFailure(r);
        if (failure) return { ...failure, count };
        return { success: true, count };
    });

    // Create GIF from video segment
    ipcMain.handle('create-gif', async (_event, params) => {
        const { inputPath, outputPath, startTime, duration, fps, width } = params;

        const vf = `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`;

        const args = [
            '-y',
            '-ss', String(startTime),
            '-t', String(duration),
            '-i', inputPath,
            '-vf', vf,
            '-loop', '0',
            '-progress', 'pipe:1',
            outputPath
        ];

        const r = await runFfmpeg({
            op: 'create-gif',
            args,
            progressChannel: 'gif-progress',
            totalUs: duration * 1_000_000
        });
        return ffmpegFailure(r) || { success: true, fileSize: fileSizeOrZero(outputPath) };
    });

    // Compress video (re-encode with quality/resolution)
    ipcMain.handle('compress-video', async (_event, params) => {
        const { inputPath, outputPath, crf, resolution, totalDuration } = params;

        const args = ['-y', '-i', inputPath];

        const vf = resolution ? `scale=${resolution}:-2` : null;
        if (vf) args.push('-vf', vf);

        args.push('-c:v', 'libx264', '-crf', String(crf), '-preset', 'medium', '-pix_fmt', 'yuv420p');
        args.push('-c:a', 'aac', '-b:a', '128k');
        args.push('-progress', 'pipe:1');
        args.push(outputPath);

        const r = await runFfmpeg({
            op: 'compress-video',
            args,
            progressChannel: 'compress-progress',
            totalUs: (totalDuration || 1) * 1_000_000
        });
        return ffmpegFailure(r) || { success: true, fileSize: fileSizeOrZero(outputPath) };
    });

    // Extract audio from video
    ipcMain.handle('extract-audio', async (_event, params) => {
        const { inputPath, outputPath, format, totalDuration } = params;

        const args = ['-y', '-i', inputPath, '-vn'];

        if (format === 'mp3') {
            args.push('-c:a', 'libmp3lame', '-q:a', '2');
        } else if (format === 'aac') {
            args.push('-c:a', 'aac', '-b:a', '192k');
        } else {
            args.push('-c:a', 'copy');
        }

        args.push('-progress', 'pipe:1');
        args.push(outputPath);

        const r = await runFfmpeg({
            op: 'extract-audio',
            args,
            progressChannel: 'audio-progress',
            totalUs: (totalDuration || 1) * 1_000_000
        });
        return ffmpegFailure(r) || { success: true, fileSize: fileSizeOrZero(outputPath) };
    });

    // Export video at different speed
    ipcMain.handle('speed-video', async (_event, params) => {
        const { inputPath, outputPath, speed, totalDuration } = params;

        const videoFilter = `setpts=${(1 / speed).toFixed(4)}*PTS`;
        const audioFilter = `atempo=${speed}`;

        const args = [
            '-y', '-i', inputPath,
            '-filter:v', videoFilter,
            '-filter:a', audioFilter,
            '-c:v', 'libx264', '-crf', '18', '-preset', 'fast', '-pix_fmt', 'yuv420p',
            '-progress', 'pipe:1',
            outputPath
        ];

        // Output runs at the new speed, so progress is measured against the
        // sped-up duration, not the input duration.
        const r = await runFfmpeg({
            op: 'speed-video',
            args,
            progressChannel: 'speed-progress',
            totalUs: ((totalDuration || 1) / speed) * 1_000_000
        });
        return ffmpegFailure(r) || { success: true, fileSize: fileSizeOrZero(outputPath) };
    });

    // Video concat (join multiple videos)
    ipcMain.handle('concat-videos', async (_event, params) => {
        const { inputPaths, outputPath, totalDuration } = params;

        // Create concat file list
        const listPath = path.join(app.getPath('temp'), `revid-concat-${Date.now()}.txt`);
        const listContent = inputPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
        fs.writeFileSync(listPath, listContent);

        const args = [
            '-y', '-f', 'concat', '-safe', '0',
            '-i', listPath,
            '-c', 'copy',
            '-progress', 'pipe:1',
            outputPath
        ];

        try {
            const r = await runFfmpeg({
                op: 'concat-videos',
                args,
                progressChannel: 'concat-progress',
                totalUs: (totalDuration || 1) * 1_000_000
            });
            return ffmpegFailure(r) || { success: true, fileSize: fileSizeOrZero(outputPath) };
        } finally {
            try { fs.unlinkSync(listPath); } catch (e) {}
        }
    });

    // Crop + trim video using ffmpeg (runs in main process).
    // crop is optional (null = keep full frame). fastCopy stream-copies the
    // trim range without re-encoding — near-instant, but cuts land on the
    // keyframe at/before the requested start.
    ipcMain.handle('crop-video', async (_event, params) => {
        const { inputPath, outputPath, crop, trim, totalDuration, fastCopy, replaceOriginal, opId } = params;

        // The editor's background export gets its own op + progress channel,
        // so it can't cancel (or be cancelled by) BatchCropDialog jobs that
        // share this handler, and their progress events never interleave.
        const op = opId === 'editor-export' ? 'editor-export' : 'crop-video';
        const progressChannel = op === 'editor-export' ? 'editor-export-progress' : 'crop-progress';

        // ffmpeg runs with -y: writing onto the file it is reading destroys it.
        const samePath = process.platform === 'win32'
            ? path.resolve(inputPath).toLowerCase() === path.resolve(outputPath).toLowerCase()
            : path.resolve(inputPath) === path.resolve(outputPath);
        if (samePath) {
            return { success: false, error: 'Output file must differ from the source video' };
        }
        const nums = [
            ...(crop ? [crop.x, crop.y, crop.width, crop.height] : []),
            ...(trim ? [trim.startTime, trim.endTime] : [])
        ];
        if (!nums.every(Number.isFinite)) {
            return { success: false, error: 'Invalid crop/trim values' };
        }

        // When trimming, the output only spans the trimmed range — measure
        // progress against that, not the full input duration.
        const outputDuration = trim
            ? Math.max(trim.endTime - trim.startTime, 0.001)
            : (totalDuration || 1);

        const useCopy = Boolean(fastCopy) && !crop;

        const buildArgs = (encoder, copy, transcodeAudio) => {
            const args = ['-y'];
            if (trim) {
                args.push('-ss', String(trim.startTime));
            }
            args.push('-i', inputPath);
            if (copy) {
                if (trim) args.push('-t', String(outputDuration));
                args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
            } else {
                if (trim) args.push('-t', String(outputDuration));
                // yuv420p/nv12 encoders reject odd dimensions; when there is
                // no user crop, still trim stray odd rows/columns off sources
                // like window captures (e.g. 1365x767).
                args.push('-vf', crop
                    ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`
                    : 'crop=trunc(iw/2)*2:trunc(ih/2)*2');
                args.push('-c:v', encoder, ...H264_ENCODE_ARGS[encoder]);
                // The fallback also re-encodes audio: an mp4-incompatible
                // audio codec (Opus in MKV) fails identically under -c:a copy.
                if (transcodeAudio) args.push('-c:a', 'aac', '-b:a', '192k');
                else args.push('-c:a', 'copy');
            }
            args.push('-movflags', '+faststart');
            args.push('-progress', 'pipe:1');
            args.push(outputPath);
            return args;
        };

        const run = (encoder, copy, transcodeAudio) => runFfmpeg({
            op,
            args: buildArgs(encoder, copy, transcodeAudio),
            progressChannel,
            totalUs: outputDuration * 1_000_000
        });

        // The encoder probe and the retry below both leave windows where no
        // ffmpeg process exists for cancel-ffmpeg to kill — compare the cancel
        // epoch around each await so a cancel landing there still sticks.
        const epoch = getCancelEpoch(op);
        const cancelledResult = { success: false, cancelled: true, error: 'Cancelled' };

        const encoder = useCopy ? 'libx264' : await getH264Encoder();
        if (getCancelEpoch(op) !== epoch) return cancelledResult;

        let r = await run(encoder, useCopy, false);

        // Fall back once to a software re-encode: a hardware encoder that
        // probed OK can still fail on a real input, and a stream copy can hit
        // codecs the mp4 container refuses (e.g. Opus audio from an MKV).
        if (r.code !== 0 && !r.cancelled && (useCopy || encoder !== 'libx264')) {
            if (getCancelEpoch(op) !== epoch) return cancelledResult;
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().webContents.send(progressChannel, 0);
            }
            r = await run('libx264', false, true);
        }

        const failure = ffmpegFailure(r);
        if (failure) {
            // Never leave a corrupt partial output at the destination.
            try { await fs.promises.unlink(outputPath); } catch (e) { /* none written */ }
            return failure;
        }
        if (replaceOriginal) {
            return await replaceOriginalFile(outputPath, inputPath);
        }
        return { success: true };
    });
}

module.exports = { registerVideoTools };
