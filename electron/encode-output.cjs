// What an encode leaves behind: the quality flags each H.264 encoder gets,
// and putting a finished file in the place of the one it was made from.
const fs = require('fs');
const path = require('path');
const { fileSizeOrZero } = require('./ffmpeg-runner.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Swap a freshly encoded temp file in over the original. Windows refuses to
// rename a file that is still open (the viewer may hold a handle briefly),
// so renames retry before giving up. The original survives every failure
// path: it is only removed after the new file is verifiably in place.
//
// The temp is always an MP4; a non-mp4 original therefore gets a NEW name
// (<base>.mp4) and the old file is deleted — renaming MP4 bytes onto a
// .mkv/.webm path would corrupt the library. Returns { newPath } so the
// renderer can follow the file.
async function replaceOriginalFile(tempPath, originalPath) {
    // Never swap in a suspiciously tiny output: ffmpeg can exit 0 with an
    // empty file (disk full at close, killed-but-reaped child).
    if (fileSizeOrZero(tempPath) < 1024) {
        try { await fs.promises.unlink(tempPath); } catch (e) { /* none written */ }
        return { success: false, error: 'Encoded file is empty — original left untouched' };
    }

    const ext = path.extname(originalPath).toLowerCase();
    const finalPath = ext === '.mp4'
        ? originalPath
        : originalPath.slice(0, originalPath.length - ext.length) + '.mp4';

    if (finalPath !== originalPath) {
        // Container change: place the new .mp4 beside the original, then
        // remove the original. Both files existing briefly is safe.
        if (fs.existsSync(finalPath)) {
            try { await fs.promises.unlink(tempPath); } catch (e) { /* keep */ }
            return { success: false, error: `${path.basename(finalPath)} already exists` };
        }
        try {
            await fs.promises.rename(tempPath, finalPath);
        } catch (e) {
            return { success: false, error: e.message };
        }
        for (let i = 0; i < 10; i++) {
            try { await fs.promises.unlink(originalPath); break; } catch (e) { await sleep(300); }
        }
        return { success: true, newPath: finalPath };
    }

    const backupPath = finalPath + '.revid-bak';
    let lastErr = null;
    for (let i = 0; i < 10; i++) {
        try {
            await fs.promises.rename(finalPath, backupPath);
            lastErr = null;
            break;
        } catch (e) {
            lastErr = e;
            await sleep(300);
        }
    }
    if (lastErr) {
        try { await fs.promises.unlink(tempPath); } catch (e) { /* keep temp as evidence */ }
        return { success: false, error: `Original file is in use: ${lastErr.message}` };
    }
    try {
        await fs.promises.rename(tempPath, finalPath);
    } catch (e) {
        try {
            await fs.promises.rename(backupPath, finalPath);
        } catch (e2) {
            return { success: false, error: `Replace failed; your original is saved as ${backupPath}` };
        }
        return { success: false, error: e.message };
    }
    try { await fs.promises.unlink(backupPath); } catch (e) { /* stray .revid-bak */ }
    return { success: true, newPath: finalPath };
}

// Per-encoder quality flags roughly matching libx264 crf 18.
const H264_ENCODE_ARGS = {
    libx264: ['-crf', '18', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'],
    h264_nvenc: ['-rc', 'vbr', '-cq', '19', '-b:v', '0', '-preset', 'p4', '-pix_fmt', 'yuv420p'],
    h264_qsv: ['-global_quality', '19', '-pix_fmt', 'nv12'],
    h264_amf: ['-rc', 'cqp', '-qp_i', '19', '-qp_p', '19', '-pix_fmt', 'yuv420p']
};

module.exports = { replaceOriginalFile, H264_ENCODE_ARGS };
