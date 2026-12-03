// HTTP side of split listening, mounted on the LAN share (which has already
// checked the token by the time a request gets here).
//
//   GET  /api/party/time    → { t }            server clock, for clock sync
//   GET  /api/party/events  → text/event-stream current state, then every change
//   POST /api/party/cmd     ← { action, position, video }   play / pause / seek
//
// The command body is sent as text/plain so a browser does not need a CORS
// preflight for it.
const { createParty } = require('./party-state.cjs');

const MAX_BODY = 4096;
const HEARTBEAT_MS = 15000;

let party = createParty();
const clients = new Set();
// path on this machine → { folder, name } inside the shared folder, or null.
// Set by the LAN share, which is the one that knows what it serves.
let resolveSrc = null;

function setSrcResolver(fn) {
    resolveSrc = typeof fn === 'function' ? fn : null;
}
let heartbeat = null;

const CORS = { 'Access-Control-Allow-Origin': '*' };

function send(res, status, body) {
    const data = JSON.stringify(body);
    res.writeHead(status, { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(data);
}

function broadcast(state) {
    const line = `data: ${JSON.stringify(state)}\n\n`;
    for (const res of clients) {
        try { res.write(line); } catch (e) { clients.delete(res); }
    }
}

function ensureHeartbeat() {
    if (heartbeat || clients.size === 0) return;
    // Proxies and idle sockets drop a silent stream; a comment line keeps it open.
    heartbeat = setInterval(() => {
        for (const res of clients) {
            try { res.write(': ping\n\n'); } catch (e) { clients.delete(res); }
        }
        if (clients.size === 0) { clearInterval(heartbeat); heartbeat = null; }
    }, HEARTBEAT_MS);
}

function openEvents(req, res) {
    res.writeHead(200, {
        ...CORS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive'
    });
    res.write(`data: ${JSON.stringify(party.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    ensureHeartbeat();
}

function readCommand(req, res) {
    let body = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
        if (tooBig) return;
        body += chunk;
        if (body.length > MAX_BODY) { tooBig = true; send(res, 413, { ok: false, error: 'too large' }); }
    });
    req.on('end', () => {
        if (tooBig) return;
        let cmd;
        try { cmd = JSON.parse(body); } catch (e) { send(res, 400, { ok: false, error: 'not JSON' }); return; }
        if (!cmd || typeof cmd !== 'object') { send(res, 400, { ok: false, error: 'not a command' }); return; }
        // A path is only meaningful on this machine: if it is a file in the
        // shared folder, the others can stream it from here. The path itself
        // goes no further, and a client cannot name a src directly.
        const { path: localPath, src: ignored, ...rest } = cmd;
        const src = typeof localPath === 'string' && resolveSrc ? resolveSrc(localPath) : null;
        const r = party.apply({ ...rest, src });
        if (!r.ok) { send(res, 400, r); return; }
        broadcast(r.state);
        send(res, 200, r);
    });
}

// Returns true when the request was a party route (handled), false otherwise.
function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/party/')) return false;
    if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...CORS, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' });
        res.end();
        return true;
    }
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /api/party/time') { send(res, 200, { t: Date.now() }); return true; }
    if (route === 'GET /api/party/events') { openEvents(req, res); return true; }
    if (route === 'POST /api/party/cmd') { readCommand(req, res); return true; }
    send(res, 404, { ok: false, error: 'no such party route' });
    return true;
}

// Sharing switched off: drop every listener and forget the session.
function closeAll() {
    for (const res of clients) { try { res.end(); } catch (e) { /* gone */ } }
    clients.clear();
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    party = createParty();
}

module.exports = { handle, closeAll, setSrcResolver };
