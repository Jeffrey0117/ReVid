// The grab endpoint is on the loopback, but any page open in the user's
// browser can POST to it. Whatever arrives before the token check must be
// answered, never thrown on: an exception here is uncaught in the main process.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const grab = require('../../electron/grab-server.cjs');

const TOKEN = 'abcdefghijklmnopqrstuv';

function post(body) {
    return new Promise((resolve) => {
        let thrown = null;
        let done = false;
        const server = http.createServer((req, res) => grab.handle(req, res));
        // The handler reads the body in an 'end' callback, so a throw there
        // arrives as an uncaught exception, exactly as it does in the app.
        const onUncaught = (e) => { thrown = e; finish(599); };
        function finish(status) {
            if (done) return;
            done = true;
            process.removeListener('uncaughtException', onUncaught);
            server.closeAllConnections();
            server.close(() => resolve({ status, thrown }));
        }
        process.once('uncaughtException', onUncaught);
        server.listen(0, '127.0.0.1', () => {
            const req = http.request({
                host: '127.0.0.1', port: server.address().port, path: '/api/grab', method: 'POST'
            }, (res) => { res.resume(); res.on('end', () => finish(res.statusCode)); });
            req.on('error', () => finish(0));
            req.end(body);
        });
    });
}

let grabbed;
test.beforeEach(() => {
    grabbed = [];
    grab.setForTest({ token: TOKEN, handler: (u) => grabbed.push(u) });
});
test.after(() => grab.setForTest());

for (const body of ['null', '42', '"text"', 'true', '[]']) {
    test(`a body of ${body} is refused, not thrown on`, async () => {
        const r = await post(body);
        assert.equal(r.thrown, null, `handler threw: ${r.thrown}`);
        assert.ok(r.status === 400 || r.status === 401, `status ${r.status}`);
        assert.deepEqual(grabbed, []);
    });
}

test('a wrong token is refused', async () => {
    const r = await post(JSON.stringify({ token: 'x'.repeat(22), url: 'https://example.com/v' }));
    assert.equal(r.status, 401);
    assert.deepEqual(grabbed, []);
});

test('the right token still hands the url on', async () => {
    const r = await post(JSON.stringify({ token: TOKEN, url: 'https://example.com/v' }));
    assert.equal(r.status, 200);
    assert.deepEqual(grabbed, ['https://example.com/v']);
});
