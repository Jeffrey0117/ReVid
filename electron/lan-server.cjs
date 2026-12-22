// Serves the open library to other devices on the network, so a phone can
// watch what is on this computer without copying or uploading anything.
//
// This exposes files, so it is off until switched on, every request needs a
// token, and only paths inside the folder the user opened are reachable.
// The phone gets a small purpose-built page rather than the desktop UI —
// that UI is built around Electron APIs a browser does not have, and it is
// not usable on a touch screen anyway.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const library = require('./library-file.cjs');
const srt = require('./srt.cjs');
const { shareRootFor } = require('./season-folder.cjs');
const partyRoutes = require('./party-routes.cjs');

const VIDEO_MIME = {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo'
};
const VIDEO_EXTS = Object.keys(VIDEO_MIME);

const PREFERRED_PORT = 31848;
// Ports this app binds elsewhere. The grab endpoint deliberately listens on
// the loopback only; this server deliberately listens on every interface, so
// the two must never meet.
const RESERVED_PORTS = new Set([31849]);

let server = null;
let token = null;
let servedRoot = null;   // only files under here are reachable
let boundPort = 0;

function makeToken() {
    return crypto.randomBytes(16).toString('base64url');
}

// The token used to be regenerated per start, so the phone's bookmark died
// every time the app restarted. It is kept beside the app's other data
// instead, and only changes when deliberately rotated.
let tokenFile = null;

function setStatePath(dir) {
    tokenFile = path.join(dir, 'lan-share.json');
}

function readState() {
    if (!tokenFile) return {};
    try { return JSON.parse(fs.readFileSync(tokenFile, 'utf8')); } catch (e) { return {}; }
}

function writeState(patch) {
    if (!tokenFile) return;
    try {
        fs.writeFileSync(tokenFile, JSON.stringify({ ...readState(), ...patch }), 'utf8');
    } catch (e) { /* a share that cannot be remembered still works now */ }
}

function stableToken() {
    const saved = readState().token;
    if (typeof saved === 'string' && saved.length >= 20) return saved;
    const fresh = makeToken();
    writeState({ token: fresh });
    return fresh;
}

// Rotating invalidates every device that had the old link, which is the
// point: it is how a share is taken back.
function rotateToken() {
    const fresh = makeToken();
    writeState({ token: fresh });
    if (server) token = fresh;
    return { success: true, ...status() };
}

// Prefer a real LAN address over loopback or virtual adapters, so the URL
// shown to the user is one a phone can actually reach.
function lanAddress() {
    const candidates = [];
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
        for (const a of addrs || []) {
            if (a.family !== 'IPv4' || a.internal) continue;
            const virtual = /vEthernet|VMware|VirtualBox|Loopback|WSL|Hyper-V/i.test(name);
            candidates.push({ address: a.address, virtual });
        }
    }
    const real = candidates.find(c => !c.virtual);
    return (real || candidates[0])?.address || '127.0.0.1';
}

// Every filesystem answer goes through this: resolve, then prove the result
// is still inside the folder the user opened.
function resolveInsideRoot(relOrAbs) {
    if (!servedRoot) return null;
    const target = path.resolve(servedRoot, relOrAbs);
    const root = path.resolve(servedRoot);
    if (target !== root && !target.startsWith(root + path.sep)) return null;
    return target;
}

// A sub must be one plain folder name. Everything is re-checked by
// resolveInsideRoot afterwards; this is the cheap first gate.
function safeSub(sub) {
    if (!sub) return '';
    if (sub.includes('/') || sub.includes('\\') || sub === '..' || sub === '.') return null;
    return sub;
}

// The seasons, or whatever subfolders hold videos. Only one level down: the
// share exists to watch a show, not to browse a disk.
function listFolders() {
    if (!servedRoot) return [];
    let entries;
    try { entries = fs.readdirSync(servedRoot, { withFileTypes: true }); } catch (e) { return []; }
    return entries
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .filter((name) => {
            try {
                return fs.readdirSync(path.join(servedRoot, name))
                    .some(n => VIDEO_EXTS.includes(path.extname(n).toLowerCase()));
            } catch (e) {
                return false;
            }
        })
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function listLibrary(sub = '') {
    if (!servedRoot) return [];
    const dir = sub ? resolveInsideRoot(sub) : servedRoot;
    if (!dir) return [];
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    return names
        .filter(n => VIDEO_EXTS.includes(path.extname(n).toLowerCase()))
        .filter(n => !/\.revid-(tmp|bak)(\.[^.]+)?$/i.test(n))
        .filter(n => !/\.revid(\.tmp)?$/i.test(n))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map((name) => {
            const full = path.join(dir, name);
            const base = name.replace(/\.[^.]+$/, '');
            let size = 0;
            try { size = fs.statSync(full).size; } catch (e) { /* gone */ }
            const cues = library.getSubtitles(full);
            return {
                name,
                size,
                hasSubs: Boolean(cues?.length) || fs.existsSync(path.join(dir, `${base}.srt`)),
                hasZh: Boolean(cues?.some(c => c.zh)) || fs.existsSync(path.join(dir, `${base}.zh.srt`))
            };
        });
}

// A video on this machine → where the share serves it ({ folder, name }), so
// split playback can tell the other machines to stream it from here. Only a
// video in the root or one folder down; anything else is not reachable.
function srcForPath(localPath) {
    if (!servedRoot || typeof localPath !== 'string' || !localPath) return null;
    if (!VIDEO_EXTS.includes(path.extname(localPath).toLowerCase())) return null;
    const rel = path.relative(path.resolve(servedRoot), path.resolve(localPath));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const parts = rel.split(path.sep);
    if (parts.length === 1) return { folder: '', name: parts[0] };
    if (parts.length === 2) return { folder: parts[0], name: parts[1] };
    return null;
}
partyRoutes.setSrcResolver(srcForPath);

function sendJson(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
}

// Range support is what makes dragging the progress bar work; without it a
// phone has to download from the start every seek.
function streamVideo(req, res, filePath) {
    let stat;
    try { stat = fs.statSync(filePath); } catch (e) { res.writeHead(404); res.end(); return; }

    const type = VIDEO_MIME[path.extname(filePath).toLowerCase()] || 'video/mp4';
    const range = req.headers.range;
    const onError = (stream) => { stream.on('error', () => res.destroy()); return stream; };

    if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m && (m[1] || m[2])) {
            let start;
            let end;
            if (m[1]) {
                start = parseInt(m[1], 10);
                end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
            } else {
                start = stat.size - Math.min(parseInt(m[2], 10), stat.size);
                end = stat.size - 1;
            }
            if (Number.isNaN(start) || start >= stat.size || start > end) {
                res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
                res.end();
                return;
            }
            res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                'Accept-Ranges': 'bytes',
                'Content-Length': end - start + 1,
                'Content-Type': type
            });
            onError(fs.createReadStream(filePath, { start, end })).pipe(res);
            return;
        }
    }
    res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': type, 'Accept-Ranges': 'bytes' });
    onError(fs.createReadStream(filePath)).pipe(res);
}

// Constant-time compare so the token can't be guessed a character at a time.
// The lengths compared are byte lengths: timingSafeEqual throws when they
// differ, and a string of the same length in characters can be longer in bytes.
function tokenMatches(given) {
    if (typeof given !== 'string' || !token) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// This is reachable by every device on the network before any token is
// checked, and nothing above it catches: whatever goes wrong while answering
// has to end as a status code, not as an exception in the main process.
function handle(req, res) {
    try {
        route(req, res);
    } catch (e) {
        if (!res.headersSent) res.writeHead(500);
        res.end();
    }
}

function route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); res.end(); return; }
    const given = url.searchParams.get('k') || '';
    if (!tokenMatches(given)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('unauthorized'); return; }

    if (url.pathname === '/' || url.pathname === '/index.html') {
        const html = require('./lan-page.cjs').render(token);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
    }

    if (partyRoutes.handle(req, res, url)) return;

    if (url.pathname === '/api/library') {
        const sub = safeSub(url.searchParams.get('folder') || '');
        if (sub === null) { res.writeHead(400); res.end(); return; }
        sendJson(res, 200, {
            root: path.basename(servedRoot || ''),
            folder: sub,
            folders: listFolders(),
            files: listLibrary(sub)
        });
        return;
    }

    if (url.pathname === '/api/video' || url.pathname === '/api/subs') {
        const name = url.searchParams.get('name') || '';
        if (name.includes('/') || name.includes('\\')) { res.writeHead(400); res.end(); return; }
        const sub = safeSub(url.searchParams.get('folder') || '');
        if (sub === null) { res.writeHead(400); res.end(); return; }
        const target = resolveInsideRoot(sub ? path.join(sub, name) : name);
        if (!target) { res.writeHead(403); res.end(); return; }

        if (url.pathname === '/api/video') { streamVideo(req, res, target); return; }

        const wantZh = url.searchParams.get('lang') === 'zh';
        // The folder library is the store; a sidecar may still exist if the
        // user brought their own subtitles.
        const cues = library.getSubtitles(target);
        if (cues?.length) {
            const body = srt.serialize(cues, wantZh ? 'zh' : 'text');
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(body);
            return;
        }
        try {
            const base = target.replace(/\.[^.]+$/, '');
            const body = fs.readFileSync(base + (wantZh ? '.zh.srt' : '.srt'), 'utf8');
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(body);
        } catch (e) {
            res.writeHead(404); res.end();
        }
        return;
    }

    res.writeHead(404); res.end();
}

function start({ folder, port = PREFERRED_PORT }) {
    if (server) stop();
    if (!folder || !fs.existsSync(folder)) {
        return { success: false, error: 'No folder is open' };
    }
    // One season open should not mean one season reachable: share the show
    // folder so the rest are in range. The "nothing outside the root" rule is
    // untouched — the root is simply one level up, and only when this really
    // is a season folder.
    servedRoot = shareRootFor(folder);
    token = stableToken();

    return new Promise((resolve) => {
        server = http.createServer(handle);

        // The preferred port can be taken — by another app, or by a previous
        // share whose socket has not finished closing. Walk forward instead
        // of failing, the way the renderer server does.
        const tryListen = (p, attemptsLeft) => {
            // Walk over ports this app already means to use. Landing on the
            // grab endpoint's port put a network-facing server on an address
            // meant to stay on the loopback, and the wildcard bind quietly
            // won every request from outside.
            if (RESERVED_PORTS.has(p) && attemptsLeft > 0) {
                tryListen(p + 1, attemptsLeft - 1);
                return;
            }
            const onError = (err) => {
                if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
                    server.removeListener('error', onError);
                    tryListen(p + 1, attemptsLeft - 1);
                    return;
                }
                server = null;
                token = null;
                servedRoot = null;
                resolve({ success: false, error: err.message });
            };
            server.once('error', onError);
            // 0.0.0.0 is the point — this is for other devices.
            server.listen(p, '0.0.0.0', () => {
                server.removeListener('error', onError);
                boundPort = server.address().port;
                // Remembered so the share comes back after a restart rather
                // than silently being off when the phone asks for it.
                //
                // The *preferred* port is saved, not the one it settled on. A
                // port taken for a moment — the previous run's socket still
                // closing — otherwise became the permanent address, and the
                // bookmarked link pointed at nothing from then on.
                writeState({ folder, port: PREFERRED_PORT, wasRunning: true });
                resolve({
                    success: true,
                    url: `http://${lanAddress()}:${boundPort}/?k=${token}`,
                    port: boundPort,
                    folder
                });
            });
        };
        tryListen(port, 9);
    });
}

// quitting=true keeps the "was running" memory so a restart resumes it; a
// user switching it off means off.
function stop({ quitting = false } = {}) {
    partyRoutes.closeAll();
    if (server) { try { server.close(); } catch (e) { /* already down */ } }
    server = null;
    token = null;
    servedRoot = null;
    boundPort = 0;
    if (!quitting) writeState({ wasRunning: false });
    return { success: true };
}

// Bring back a share that was on when the app last closed.
async function resume() {
    const saved = readState();
    if (!saved.wasRunning || !saved.folder) return { success: false, resumed: false };
    if (!fs.existsSync(saved.folder)) return { success: false, resumed: false };
    const r = await start({ folder: saved.folder, port: saved.port || PREFERRED_PORT });
    return { ...r, resumed: r.success };
}

function status() {
    return server
        ? { running: true, url: `http://${lanAddress()}:${boundPort}/?k=${token}`, folder: servedRoot }
        : { running: false };
}

// For tests: the request handler without opening a port on the network, and a
// way to give it a token and a folder to serve.
function setForTest({ token: t = null, root = null } = {}) {
    token = t;
    servedRoot = root;
}

module.exports = { start, stop, status, resume, rotateToken, setStatePath, srcForPath, handle, setForTest };
