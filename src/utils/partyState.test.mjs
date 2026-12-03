import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createParty, expectedPosition, LEAD_MS } = require('../../electron/party-state.cjs');

function clock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms) => { t += ms; } };
}

test('a new party is paused at the start', () => {
    const c = clock();
    const s = createParty({ now: c.now }).snapshot();
    assert.equal(s.playing, false);
    assert.equal(s.position, 0);
    assert.equal(s.seq, 0);
});

// Both machines need time to hear about it before the start, or one of them
// starts late and has to jump.
test('play starts in the future, so every machine hears it in time', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    const r = party.apply({ action: 'play', position: 12.5, video: 'a.mp4' });
    assert.equal(r.ok, true);
    assert.equal(r.state.playing, true);
    assert.equal(r.state.at, c.now() + LEAD_MS);
    assert.equal(r.state.position, 12.5);
    assert.equal(r.state.video, 'a.mp4');
    assert.equal(r.state.seq, 1);
});

test('pause freezes the position it was given', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    party.apply({ action: 'play', position: 0 });
    c.advance(5000);
    const r = party.apply({ action: 'pause', position: 4.2 });
    assert.equal(r.state.playing, false);
    assert.equal(r.state.position, 4.2);
});

test('seek while playing keeps playing, after the same lead', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    party.apply({ action: 'play', position: 0 });
    const r = party.apply({ action: 'seek', position: 60 });
    assert.equal(r.state.playing, true);
    assert.equal(r.state.at, c.now() + LEAD_MS);
    assert.equal(r.state.position, 60);
});

test('seek while paused stays paused', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    const r = party.apply({ action: 'seek', position: 30 });
    assert.equal(r.state.playing, false);
    assert.equal(r.state.position, 30);
});

test('a seek keeps the video name already known', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    party.apply({ action: 'play', position: 0, video: 'a.mp4' });
    assert.equal(party.apply({ action: 'seek', position: 3 }).state.video, 'a.mp4');
});

test('nonsense is refused and leaves the state alone', () => {
    const c = clock();
    const party = createParty({ now: c.now });
    for (const bad of [null, {}, { action: 'jump', position: 1 }, { action: 'play', position: -1 },
        { action: 'play', position: 'x' }, { action: 'play', position: Infinity },
        { action: 'play', position: 1, video: 'x'.repeat(1000) }]) {
        assert.equal(party.apply(bad).ok, false, JSON.stringify(bad));
    }
    assert.equal(party.snapshot().seq, 0);
});

test('expected position: before the start it waits, after it runs', () => {
    const s = { playing: true, position: 10, at: 5000 };
    assert.equal(expectedPosition(s, 4000), 10);
    assert.equal(expectedPosition(s, 7500), 12.5);
    assert.equal(expectedPosition({ ...s, playing: false }, 99999), 10);
});

test('the stream source follows the video', () => {
    const party = createParty({ now: () => 1 });
    const src = { folder: 'S01', name: 'e1.mp4' };
    assert.deepEqual(party.apply({ action: 'play', position: 0, video: 'e1.mp4', src }).state.src, src);
    // the other machine, streaming it, pauses: same video, source kept
    assert.deepEqual(party.apply({ action: 'pause', position: 3, video: 'e1.mp4' }).state.src, src);
    // someone moves to a YouTube video: nothing to stream any more
    assert.equal(party.apply({ action: 'play', position: 0, video: 'dQw4w9WgXcQ' }).state.src, null);
});

test('a stream source must be a plain file in the share', () => {
    const party = createParty({ now: () => 1 });
    for (const src of [{ folder: '..', name: 'x.mp4' }, { folder: '', name: '../x.mp4' },
        { folder: 'a/b', name: 'x.mp4' }, { folder: '', name: '' }, 'x.mp4']) {
        assert.equal(party.apply({ action: 'play', position: 0, src }).ok, false, JSON.stringify(src));
    }
});

test('snapshots are copies, not the live state', () => {
    const party = createParty({ now: () => 1 });
    const s = party.snapshot();
    s.position = 99;
    assert.equal(party.snapshot().position, 0);
});
