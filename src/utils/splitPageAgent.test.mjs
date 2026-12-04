import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The agent is injected into a web page (YouTube) as source text, so it is
// tested the same way: run the text in a context that looks like that page.
const source = readFileSync(new URL('../../plugins/revid-split/index.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'console', `"use strict";\n${source}\n`)(mod, mod.exports, console);
const { AGENT_SRC, REPORT_PREFIX } = mod.exports._internals;

function fakeVideo() {
    const listeners = {};
    return {
        currentTime: 0, paused: true, playbackRate: 1,
        play() { this.paused = false; (listeners.play || []).forEach(f => f()); return Promise.resolve(); },
        pause() { this.paused = true; (listeners.pause || []).forEach(f => f()); },
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        fire(type) { (listeners[type] || []).forEach(f => f()); }
    };
}

function fakeNode(kind) {
    const node = {
        kind, outs: [], frequency: { value: 0 }, gain: { value: 1 },
        connect(n) { node.outs.push(n); return n; },
        disconnect() { node.outs = []; }
    };
    return node;
}

function makePage({ ad = false } = {}) {
    const video = fakeVideo();
    const logs = [];
    const timers = [];
    let clock = 1_000_000;
    const ctx = {
        state: 'running', outputLatency: 0, baseLatency: 0, destination: fakeNode('dest'),
        createMediaElementSource: () => fakeNode('source'),
        createGain: () => fakeNode('gain'),
        resume() {}
    };
    const sandbox = {
        URL,
        location: { href: 'https://www.youtube.com/watch?v=abc123' },
        performance: { timeOrigin: 0, now: () => clock },
        document: {
            querySelector: (sel) => (sel.includes('video') ? video : (sel === '.ad-showing' && ad ? {} : null))
        },
        console: { log: (m) => logs.push(m), warn() {} },
        setInterval: (fn) => { timers.push(fn); return timers.length; },
        setTimeout: (fn) => { fn(); return 1; },
        clearTimeout() {},
        AudioContext: function () { return ctx; },
        BiquadFilterNode: function (c, opts) { return Object.assign(fakeNode(opts.type), { frequency: { value: opts.frequency } }); }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(AGENT_SRC, sandbox);
    return {
        video, logs, sandbox,
        tick: () => timers.forEach(f => f()),
        advance: (ms) => { clock += ms; },
        agent: sandbox.__revidSplit
    };
}

test('the agent installs once, even when injected again', () => {
    const p = makePage();
    const first = p.agent;
    vm.runInContext(AGENT_SRC, p.sandbox);
    assert.equal(p.sandbox.__revidSplit, first);
});

test('a bass speaker gets two lowpass stages between the source and the volume', () => {
    const p = makePage();
    p.agent.update({ role: 'bass', freq: 150 });
    const src = p.sandbox.__revidSource;
    const f1 = src.outs[0];
    assert.equal(f1.kind, 'lowpass');
    assert.equal(f1.outs[0].kind, 'lowpass');
    const vol = f1.outs[0].outs[0];
    assert.equal(vol.kind, 'gain', 'then this speaker\'s own volume');
    assert.equal(vol.outs[0], p.sandbox.__revidGain);
    assert.equal(f1.frequency.value, 150);
});

test('this speaker\'s volume is applied, and changed in place', () => {
    const p = makePage();
    p.agent.update({ role: 'full', volume: 1.5 });
    const vol = p.sandbox.__revidSource.outs[0];
    assert.equal(vol.gain.value, 1.5);
    p.agent.update({ volume: 0.5 });
    assert.equal(p.sandbox.__revidSource.outs[0], vol);
    assert.equal(vol.gain.value, 0.5);
});

test('back to full range removes the filters', () => {
    const p = makePage();
    p.agent.update({ role: 'vocal' });
    assert.equal(p.sandbox.__revidSource.outs[0].kind, 'highpass');
    p.agent.update({ role: 'full' });
    assert.equal(p.sandbox.__revidSource.outs[0], p.sandbox.__revidGain);
});

test('full range never touches a page that was never split', () => {
    const p = makePage();
    p.agent.update({ role: 'full' });
    assert.equal(p.sandbox.__revidSource, undefined);
});

test('a paused shared state pauses the page and moves it there', () => {
    const p = makePage();
    p.video.paused = false;
    p.agent.update({ connected: true, offset: 0, remote: { seq: 1, playing: false, position: 42, at: 0 } });
    assert.equal(p.video.paused, true);
    assert.equal(p.video.currentTime, 42);
});

test('what the page itself does is reported, but not what the agent did', () => {
    const p = makePage();
    p.agent.update({ connected: true, remote: { seq: 1, playing: false, position: 5, at: 0 } });
    assert.equal(p.logs.length, 0, 'the agent following the state is not echoed back');
    p.advance(1000);
    p.video.currentTime = 30;
    p.video.fire('seeked');
    assert.equal(p.logs.length, 1);
    assert.ok(p.logs[0].startsWith(REPORT_PREFIX));
    const msg = JSON.parse(p.logs[0].slice(REPORT_PREFIX.length));
    assert.deepEqual(msg, { action: 'seek', position: 30, video: 'abc123' });
});

// Picking another video inside YouTube is how one machine moves everyone on.
test('moving to another video in the page is reported with its id', () => {
    const p = makePage();
    p.agent.update({ connected: true, host: true, remote: { seq: 1, playing: false, position: 5, at: 0, video: 'abc123' } });
    p.advance(1000);
    p.sandbox.location.href = 'https://www.youtube.com/watch?v=zzzzzzzzzzz';
    p.video.play();
    const msg = JSON.parse(p.logs.at(-1).slice(REPORT_PREFIX.length));
    assert.equal(msg.action, 'play');
    assert.equal(msg.video, 'zzzzzzzzzzz');
});

// The bug from the real run: YouTube adds its player after the page loads,
// so the first push finds no <video>. Status has to say so, or the plugin
// never pushes again and the page never follows anything.
test('status says whether the page\'s <video> has been taken hold of', () => {
    const p = makePage();
    assert.equal(p.agent.status().bound, false);
    p.agent.update({ connected: true });
    assert.equal(p.agent.status().bound, true);
});

test('a fresh page on a video nobody shared announces it, without touching it', () => {
    const p = makePage();
    p.video.currentTime = 7;
    p.agent.update({ connected: true, host: true, remote: { seq: 4, playing: true, position: 99, at: 0, video: 'otherVideo1' } });
    assert.equal(p.video.currentTime, 7, 'positions of another video are not applied here');
    const msg = JSON.parse(p.logs.at(-1).slice(REPORT_PREFIX.length));
    assert.deepEqual(msg, { action: 'pause', position: 7, video: 'abc123' });
    p.agent.update({ remote: { seq: 5, playing: true, position: 99, at: 0, video: 'otherVideo1' } });
    assert.equal(p.logs.length, 1, 'announced once');
});

test('a page that was following does not announce when the others move on', () => {
    const p = makePage();
    p.agent.update({ connected: true, remote: { seq: 1, playing: false, position: 5, at: 0, video: 'abc123' } });
    p.agent.update({ remote: { seq: 2, playing: true, position: 0, at: 0, video: 'otherVideo1' } });
    assert.equal(p.logs.length, 0);
    assert.equal(p.video.currentTime, 5);
});

test('nothing is reported while not connected', () => {
    const p = makePage();
    p.agent.update({ role: 'bass' });
    p.advance(1000);
    p.video.fire('seeked');
    assert.equal(p.logs.length, 0);
});

test('ads are left alone', () => {
    const p = makePage({ ad: true });
    p.agent.update({ connected: true, remote: { seq: 1, playing: false, position: 42, at: 0 } });
    assert.equal(p.video.currentTime, 0);
    p.advance(1000);
    p.video.fire('seeked');
    assert.equal(p.logs.length, 0);
});

test('while playing, a page running ahead is slowed down', () => {
    const p = makePage();
    // started at server time 1_000_000 from 10s; now 2s later it should be at 12s
    p.agent.update({ connected: true, offset: 0, remote: { seq: 1, playing: true, position: 10, at: 1_000_000 } });
    p.advance(2000);
    p.video.paused = false;
    p.video.currentTime = 12.05;
    p.tick(); p.tick(); // the first ticks after a start are skipped on purpose
    p.tick();
    assert.ok(p.video.playbackRate < 1, `rate ${p.video.playbackRate}`);
    assert.equal(p.agent.status().diffMs, 50);
});

// The loop from the real two-machine run (2026-12-04): YouTube takes longer
// than the 600 ms quiet window to finish a seek over the network, so the
// page's own 'seeked' came back as if someone had dragged the bar. The
// command went out, both machines followed it, seeked late again: stop, play,
// stop, play, forever.
test('a late seeked from following the state is not sent back', () => {
    const p = makePage();
    p.agent.update({ connected: true, offset: 0, remote: { seq: 1, playing: false, position: 42, at: 0, video: 'abc123' } });
    p.advance(3000); // the network was slow
    p.video.fire('seeked');
    assert.equal(p.logs.length, 0);
});

test('a late play from following a start is not sent back', () => {
    const p = makePage();
    p.agent.update({ connected: true, offset: 0, remote: { seq: 1, playing: true, position: 10, at: 1_000_000, video: 'abc123' } });
    p.advance(3000);
    p.video.paused = true;
    p.video.play();
    assert.equal(p.logs.length, 0);
});

test('a real drag of the bar is still sent, however late', () => {
    const p = makePage();
    p.agent.update({ connected: true, offset: 0, remote: { seq: 1, playing: false, position: 42, at: 0, video: 'abc123' } });
    p.advance(3000);
    p.video.currentTime = 200;
    p.video.fire('seeked');
    assert.equal(JSON.parse(p.logs.at(-1).slice(REPORT_PREFIX.length)).action, 'seek');
});

// The other half of that run: the second machine opened on the video it
// had last time, announced it, dragged the host there, was dragged back,
// reloaded, announced again... Only the host moves everyone to a video.
test('a machine that is not the host never announces its video', () => {
    const p = makePage();
    p.agent.update({ connected: true, host: false, remote: { seq: 4, playing: true, position: 99, at: 0, video: 'otherVideo1' } });
    p.advance(1000);
    p.video.play();
    assert.equal(p.logs.length, 0);
});
