// Batch cut: find where a known stretch of audio sits in each file of a
// season, then cut every file at that point.
const { ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { getCancelEpoch, getH264Encoder, runFfmpeg, ffmpegFailure } = require('./ffmpeg-runner.cjs');
const {
    extractEnvelope, findSegmentOffset, probeDuration, FRAMES_PER_SECOND
} = require('./segment-matcher.cjs');
const { parallelMap, STOP } = require('./parallel-map.cjs');
const { createAnchor } = require('./scan-anchor.cjs');
const library = require('./library-file.cjs');
const { replaceOriginalFile, H264_ENCODE_ARGS } = require('./encode-output.cjs');

function registerBatchCut({ getMainWindow }) {
    // Scan a batch of videos for the position of a known audio segment
    // (the batch-cut "template"). Sequential; per-file progress events on
    // 'segment-scan-progress'. Cancellable via cancel-ffmpeg('segment-scan').
    ipcMain.handle('find-segment-matches', async (_event, params) => {
        const { templatePath, templateStart, templateEnd, targets } = params;
        if (!Array.isArray(targets) || targets.length === 0) {
            return { success: false, error: 'No target files' };
        }
        if (![templateStart, templateEnd].every(Number.isFinite) || templateEnd - templateStart < 0.5) {
            return { success: false, error: 'Invalid template range' };
        }

        const epoch = getCancelEpoch('segment-scan');
        const sendProgress = (payload) => {
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().webContents.send('segment-scan-progress', payload);
            }
        };

        const templateEnv = await extractEnvelope(templatePath, {
            op: 'segment-scan',
            start: templateStart,
            duration: templateEnd - templateStart
        });
        // A cancel can kill the template decode itself — report it as a
        // cancel, not as "no audio", and never scan with a truncated template.
        if (getCancelEpoch('segment-scan') !== epoch) {
            return { success: false, cancelled: true, error: 'Cancelled' };
        }
        if (!templateEnv) {
            return { success: false, error: 'Template segment has no usable audio' };
        }

        // Decoding a file's audio is mostly waiting on the disk, so running
        // one at a time left a whole season to a single core. Half the cores,
        // capped, leaves room for playback and the whisper queue.
        const lanes = Math.max(2, Math.min(6, Math.floor(os.cpus().length / 2)));

        // The same segment sits at nearly the same place in every episode of
        // a season, so a window around it decodes a fraction of the file —
        // measured at 7x on this library. Across seasons the position moves,
        // so the anchor follows the scan rather than being fixed by the
        // first few files; a fixed one would be right for season one and
        // wrong for the other seven, making a whole-show scan slower than
        // having no anchor at all.
        const WINDOW_MARGIN = 120;
        const templateLen = templateEnd - templateStart;

        let cancelled = false;
        const stop = () => { cancelled = true; return STOP; };
        const aborted = () => cancelled || getCancelEpoch('segment-scan') !== epoch;

        const scoreOf = (env, windowStart = 0) => {
            const m = findSegmentOffset(env, templateEnv);
            return { found: m.found, score: m.score, matchStart: m.offsetSeconds + windowStart };
        };

        const fullScan = async (target) => {
            const env = await extractEnvelope(target, { op: 'segment-scan' });
            if (!env) {
                return { path: target, found: false, score: 0, matchStart: 0, targetDuration: 0, noAudio: true };
            }
            return {
                path: target,
                ...scoreOf(env),
                // Audio length ≈ video length; lets the dialog reject cut
                // points at or after the end of the file.
                targetDuration: env.length / FRAMES_PER_SECOND
            };
        };

        const windowScan = async (target, anchor) => {
            const from = Math.max(0, anchor - WINDOW_MARGIN);
            const span = templateLen + WINDOW_MARGIN * 2;
            const [env, duration] = await Promise.all([
                extractEnvelope(target, { op: 'segment-scan', start: from, duration: span }),
                probeDuration(target)
            ]);
            if (!env) return null;
            const hit = scoreOf(env, from);
            // A weak hit here means the guess was wrong for this file, not
            // that there is nothing to find.
            if (!hit.found) return null;
            return { path: target, ...hit, targetDuration: duration };
        };

        const results = new Array(targets.length);
        // One anchor per folder: seasons are folders, and that is exactly
        // where the segment's position changes.
        const anchors = new Map();
        const anchorFor = (target) => {
            const dir = path.dirname(target);
            if (!anchors.has(dir)) anchors.set(dir, createAnchor());
            return anchors.get(dir);
        };

        let windowed = 0;
        let full = 0;

        await parallelMap(targets, lanes, async (target, i) => {
            if (aborted()) return stop();

            // Already done: skip without touching the file. This is the
            // whole difference between rescanning a show and rescanning
            // only the part of it that still needs work.
            if (library.wasCut(target)) {
                const r = { path: target, found: false, score: 0, matchStart: 0, targetDuration: 0, alreadyCut: true };
                results[i] = r;
                sendProgress({ index: i, path: target, phase: 'done', result: r });
                return r;
            }

            sendProgress({ index: i, path: target, phase: 'scanning' });

            const anchor = anchorFor(target);
            const guess = anchor.get();

            let r = null;
            if (guess !== null) {
                r = await windowScan(target, guess);
                if (aborted()) return stop();
                if (r) windowed += 1;
                else anchor.miss();
            }
            if (!r) {
                r = await fullScan(target);
                if (aborted()) return stop();
                full += 1;
            }
            if (r.found) anchor.record(r.matchStart);

            results[i] = r;
            sendProgress({ index: i, path: target, phase: 'done', result: r });
            return r;
        });

        if (cancelled) return { success: false, cancelled: true, error: 'Cancelled' };
        console.log(`[scan] ${targets.length} files: ${windowed} windowed, ${full} full`);
        return { success: true, results: results.filter(Boolean), windowed, full };
    });

    // Cut each video so only [0, cutAt) survives. Sequential; progress via
    // 'batch-cut-progress' ({index, path} on file start, {index, pct} during).
    // fastCopy keeps streams as-is (start at 0 is naturally keyframe-aligned);
    // otherwise re-encode on the detected H.264 encoder.
    ipcMain.handle('batch-cut-videos', async (_event, params) => {
        const { jobs, replaceOriginal: replaceAll, fastCopy } = params;
        if (!Array.isArray(jobs) || jobs.length === 0) {
            return { success: false, error: 'No cut jobs' };
        }

        const epoch = getCancelEpoch('batch-cut');
        const sendProgress = (payload) => {
            if (getMainWindow() && !getMainWindow().isDestroyed()) {
                getMainWindow().webContents.send('batch-cut-progress', payload);
            }
        };

        const encoder = fastCopy ? 'libx264' : await getH264Encoder();
        const results = [];

        // Output names must never collide with another job's INPUT (a prior
        // run's "-cut.mp4" may itself be in the batch) nor silently overwrite
        // an existing file — this is a bulk operation with no save dialog.
        const normalizePath = (p) => (process.platform === 'win32'
            ? path.resolve(p).toLowerCase()
            : path.resolve(p));
        const reserved = new Set(jobs.map(j => normalizePath(j.inputPath)));
        const pickOutputPath = (dir, base) => {
            let candidate = path.join(dir, `${base}-cut.mp4`);
            for (let n = 2; reserved.has(normalizePath(candidate)) || fs.existsSync(candidate); n++) {
                candidate = path.join(dir, `${base}-cut-${n}.mp4`);
            }
            reserved.add(normalizePath(candidate));
            return candidate;
        };

        for (let i = 0; i < jobs.length; i++) {
            if (getCancelEpoch('batch-cut') !== epoch) {
                return { success: false, cancelled: true, results, error: 'Cancelled' };
            }
            const { inputPath, cutAt } = jobs[i];
            if (!Number.isFinite(cutAt) || cutAt <= 0.1) {
                const result = { path: inputPath, success: false, error: 'Invalid cut point' };
                results.push(result);
                sendProgress({ index: i, path: inputPath, phase: 'done', result });
                continue;
            }
            sendProgress({ index: i, path: inputPath, phase: 'start' });

            const ext = path.extname(inputPath);
            const base = path.basename(inputPath, ext);
            const dir = path.dirname(inputPath);
            const outputPath = replaceAll
                ? path.join(dir, `${base}.revid-tmp.mp4`)
                : pickOutputPath(dir, base);

            const buildArgs = (enc, copy, transcodeAudio) => {
                const args = ['-y', '-i', inputPath, '-t', String(cutAt)];
                if (copy) {
                    args.push('-c', 'copy', '-avoid_negative_ts', 'make_zero');
                } else {
                    args.push('-vf', 'crop=trunc(iw/2)*2:trunc(ih/2)*2');
                    args.push('-c:v', enc, ...H264_ENCODE_ARGS[enc]);
                    if (transcodeAudio) args.push('-c:a', 'aac', '-b:a', '192k');
                    else args.push('-c:a', 'copy');
                }
                args.push('-movflags', '+faststart', '-progress', 'pipe:1', outputPath);
                return args;
            };

            let r = await runFfmpeg({
                op: 'batch-cut',
                args: buildArgs(encoder, Boolean(fastCopy), false),
                progressChannel: 'batch-cut-progress-pct',
                totalUs: cutAt * 1_000_000
            });
            // Same fallback as single export: software re-encode (with audio
            // transcode — mp4-incompatible audio fails -c:a copy identically).
            // Retrying an identical libx264 command would just double the cost.
            if (r.code !== 0 && !r.cancelled && (fastCopy || encoder !== 'libx264')) {
                if (getCancelEpoch('batch-cut') !== epoch) {
                    return { success: false, cancelled: true, results, error: 'Cancelled' };
                }
                r = await runFfmpeg({
                    op: 'batch-cut',
                    args: buildArgs('libx264', false, true),
                    progressChannel: 'batch-cut-progress-pct',
                    totalUs: cutAt * 1_000_000
                });
            }

            const failure = ffmpegFailure(r);
            if (failure) {
                try { await fs.promises.unlink(outputPath); } catch (e) { /* none written */ }
                results.push({ path: inputPath, success: false, error: failure.error, cancelled: failure.cancelled });
                if (failure.cancelled) {
                    return { success: false, cancelled: true, results, error: 'Cancelled' };
                }
            } else if (replaceAll) {
                const swapped = await replaceOriginalFile(outputPath, inputPath);
                results.push({ path: inputPath, success: swapped.success, error: swapped.error, newPath: swapped.newPath });
                // Recorded so a later scan skips it. Without this a trimmed
                // season gets scanned again, finds nothing real, and latches
                // onto whatever is near the end.
                if (swapped.success) {
                    try { library.setCut(swapped.newPath || inputPath, { cutAt, replaced: true }); } catch (e) { /* not fatal */ }
                }
            } else {
                results.push({ path: inputPath, success: true, outputPath });
                try { library.setCut(outputPath, { cutAt, replaced: false, from: inputPath }); } catch (e) { /* not fatal */ }
            }
            sendProgress({ index: i, path: inputPath, phase: 'done', result: results[results.length - 1] });
        }
        return { success: true, results };
    });
}

module.exports = { registerBatchCut };
