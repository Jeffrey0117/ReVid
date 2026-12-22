// The share listens on every interface, so the token check is the first thing
// any device on the wifi can reach. It must answer 4xx to anything malformed,
// never throw: an exception here is uncaught in the main process.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lan = require('../../electron/lan-server.cjs');

const TOKEN = 'abcdefghijklmnopqrstuv';   // 22 chars, like a real one

// Runs the real handler on the loopback and reports what it did, including
// "it threw" — which in the app is an uncaught exception in the main process.
function ask(requestPath) {
    return new Promise((resolve) => {
        let thrown = null;
        const server = http.createServer((req, res) => {
            try { lan.handle(req, res); } catch (e) {
                thrown = e;
                res.writeHead(599); res.end();
            }
        });
        server.listen(0, '127.0.0.1', () => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path: requestPath }, (res) => {
                res.resume();
                res.on('end', () => server.close(() => resolve({ status: res.statusCode, thrown })));
            });
            req.end();
        });
    });
}

test.beforeEach(() => lan.setForTest({ token: TOKEN, root: null }));
test.after(() => lan.setForTest());

test('a token of the right length in characters but not in bytes is refused, not thrown on', async () => {
    // 22 × "é": same string length as the token, twice the bytes.
    const r = await ask('/?k=' + '%C3%A9'.repeat(22));
    assert.equal(r.thrown, null, `handler threw: ${r.thrown?.code || r.thrown}`);
    assert.equal(r.status, 401);
});

test('a request line that is not a usable URL is refused, not thrown on', async () => {
    const r = await ask('//');
    assert.equal(r.thrown, null, `handler threw: ${r.thrown?.code || r.thrown}`);
    assert.equal(r.status, 400);
});

test('a wrong token and a missing token are refused', async () => {
    assert.equal((await ask('/?k=' + 'x'.repeat(22))).status, 401);
    assert.equal((await ask('/api/library')).status, 401);
});

test('the right token still gets in', async () => {
    const r = await ask('/?k=' + TOKEN);
    assert.equal(r.thrown, null);
    assert.equal(r.status, 200);
});
