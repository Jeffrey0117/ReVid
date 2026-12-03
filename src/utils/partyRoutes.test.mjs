import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const routes = require('../../electron/party-routes.cjs');

function serve() {
    const server = http.createServer((req, res) => {
        if (!routes.handle(req, res, new URL(req.url, 'http://x'))) { res.writeHead(404); res.end(); }
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Read the event stream until `count` messages have arrived.
function listen(base, count) {
    return new Promise((resolve, reject) => {
        const got = [];
        const req = http.get(`${base}/api/party/events`, (res) => {
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buf += chunk;
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const block = buf.slice(0, i);
                    buf = buf.slice(i + 2);
                    if (block.startsWith('data: ')) got.push(JSON.parse(block.slice(6)));
                    if (got.length === count) { req.destroy(); resolve(got); }
                }
            });
        });
        req.on('error', (e) => { if (got.length < count) reject(e); });
    });
}

test('time, events and commands work over HTTP', async (t) => {
    const server = await serve();
    t.after(() => { routes.closeAll(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const time = await (await fetch(`${base}/api/party/time`)).json();
    assert.ok(Math.abs(time.t - Date.now()) < 1000);

    const messages = listen(base, 2);
    await new Promise(r => setTimeout(r, 50));
    const r = await fetch(`${base}/api/party/cmd`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ action: 'play', position: 3, video: 'song.mp4' })
    });
    assert.equal(r.status, 200);

    const [first, second] = await messages;
    assert.equal(first.playing, false, 'a new listener gets the current state first');
    assert.equal(second.playing, true);
    assert.equal(second.video, 'song.mp4');
    assert.ok(second.at > Date.now() - 100, 'start is scheduled ahead');
});

test('a bad command is refused', async (t) => {
    const server = await serve();
    t.after(() => { routes.closeAll(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const bad = await fetch(`${base}/api/party/cmd`, { method: 'POST', body: 'nope' });
    assert.equal(bad.status, 400);
    const big = await fetch(`${base}/api/party/cmd`, { method: 'POST', body: 'x'.repeat(10000) });
    assert.equal(big.status, 413);
});
