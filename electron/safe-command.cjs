// Where a program started by name really comes from.
//
// On Windows, starting `node` or `claude` by bare name looks in the current
// folder before PATH. When a video is opened with ReVid from Explorer, the
// current folder is the video's folder — so a `node.exe` sitting next to a
// video someone shared would be the one that runs.
//
// Two answers, both used: look the name up on PATH ourselves and start the
// full path, and step out of the launch folder so anything that still starts
// a program by name (a dependency, for instance) finds the real one.
const fs = require('fs');
const path = require('path');

// Only what can be started without a shell. A .cmd or .bat needs one.
const WINDOWS_EXTENSIONS = ['.exe', '.com'];

// A file that can be started. Off Windows that also means it is marked as
// runnable; one that is not must not hide a working copy further along PATH.
function isFile(file) {
    try {
        if (!fs.statSync(file).isFile()) return false;
        if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
        return true;
    } catch (e) {
        return false;
    }
}

// The full path of `name` from PATH, or null. Entries that are empty or
// relative are skipped: both mean "wherever the process happens to be".
function findOnPath(name, { env = process.env, platform = process.platform, exists = isFile } = {}) {
    if (typeof name !== 'string' || !name || /[\\/]/.test(name)) return null;
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const raw = (platform === 'win32' ? (env.Path || env.PATH) : env.PATH) || '';
    const names = platform === 'win32'
        ? (pathApi.extname(name) ? [name] : WINDOWS_EXTENSIONS.map(ext => name + ext))
        : [name];

    for (const entry of raw.split(pathApi.delimiter)) {
        const dir = entry.trim().replace(/^"(.*)"$/, '$1');
        if (!dir || !pathApi.isAbsolute(dir)) continue;
        for (const candidate of names) {
            const full = pathApi.join(dir, candidate);
            if (exists(full)) return full;
        }
    }
    return null;
}

// Move the process to the app's own folder. Paths given on the command line
// are made absolute first, since they were written relative to where we were.
// Returns the argv to use from here on.
function leaveLaunchFolder({ argv, cwd, execPath, chdir, exists = fs.existsSync }) {
    const resolved = argv.map((arg, i) => {
        if (i === 0 || !arg || arg.startsWith('-') || path.isAbsolute(arg)) return arg;
        const full = path.resolve(cwd, arg);
        return exists(full) ? full : arg;
    });
    try { chdir(path.dirname(execPath)); } catch (e) { /* stay put rather than not start */ }
    return resolved;
}

module.exports = { findOnPath, leaveLaunchFolder };
