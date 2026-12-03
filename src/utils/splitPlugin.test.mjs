import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Evaluated the way the plugin runtime does it: CommonJS-shaped source in a
// function scope.
const source = readFileSync(new URL('../../plugins/revid-split/index.js', import.meta.url), 'utf8');
const module = { exports: {} };
new Function('module', 'exports', 'console', `"use strict";\n${source}\n`)(module, module.exports, console);
const { expectedPosition, pickOffset, decideCorrection, parseShareUrl } = module.exports._internals;

test('the plugin exposes activate and deactivate', () => {
    assert.equal(typeof module.exports.activate, 'function');
    assert.equal(typeof module.exports.deactivate, 'function');
});

test('the manifest lists only permissions ReVid knows', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../plugins/revid-split/plugin.json', import.meta.url), 'utf8'));
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    // plugin-host requires electron at load; read the list from its source instead.
    const host = readFileSync(req.resolve('../../electron/plugin-host.cjs'), 'utf8');
    const known = /KNOWN_PERMISSIONS = \[([^\]]+)\]/.exec(host)[1];
    for (const p of manifest.permissions) assert.ok(known.includes(`'${p}'`), p);
    assert.equal(manifest.id, 'revid-split');
});

test('the plugin agrees with the server on where the video should be', async () => {
    const { createRequire } = await import('node:module');
    const server = createRequire(import.meta.url)('../../electron/party-state.cjs');
    const s = { playing: true, position: 10, at: 5000 };
    for (const t of [0, 5000, 5001, 9000, 123456]) {
        assert.equal(expectedPosition(s, t), server.expectedPosition(s, t));
    }
});

test('clock offset comes from the fastest round trip', () => {
    assert.equal(pickOffset([]), null);
    assert.equal(pickOffset([
        { rtt: 40, offset: 900 },
        { rtt: 3, offset: 120 },
        { rtt: 15, offset: 300 }
    ]), 120);
});

test('far off: seek; a little off: nudge the speed; on time: normal speed', () => {
    assert.equal(decideCorrection(0.5).action, 'seek');
    assert.equal(decideCorrection(-0.3).action, 'seek');

    const ahead = decideCorrection(0.03);
    assert.equal(ahead.action, 'rate');
    assert.ok(ahead.rate < 1, 'ahead slows down');

    const behind = decideCorrection(-0.03);
    assert.ok(behind.rate > 1, 'behind speeds up');

    assert.deepEqual(decideCorrection(0.005), { action: 'rate', rate: 1 });
});

// More than a few percent and the pitch shift is audible.
test('speed nudges stay small', () => {
    for (const d of [0.2, -0.2, 0.1, -0.1]) {
        const { rate } = decideCorrection(d);
        assert.ok(rate >= 0.96 && rate <= 1.04, `${d} → ${rate}`);
    }
});

test('the share address is read for its origin and token', () => {
    assert.deepEqual(parseShareUrl(' http://192.168.1.5:31848/?k=abc123 '),
        { origin: 'http://192.168.1.5:31848', token: 'abc123' });
    assert.equal(parseShareUrl('http://192.168.1.5:31848/'), null);
    assert.equal(parseShareUrl('not a url'), null);
    assert.equal(parseShareUrl('file:///c:/x?k=1'), null);
    assert.equal(parseShareUrl(''), null);
});
