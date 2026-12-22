// What the app does before its first picture is on screen decides how fast it
// feels. Electron cannot be started in a test here, so most of these read the
// source and check that the slow things are still kept off the start-up path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { whenSdkReady } from './letMeUseSdk.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const require = createRequire(import.meta.url);

test('the login script does not hold up the app', () => {
    // `defer` scripts and module scripts run in document order, so a deferred
    // remote script ahead of the app made React wait for the network.
    const tag = read('index.html').match(/<script[^>]*letmeuse\.js[^>]*>/)?.[0] || '';
    assert.ok(tag, 'the login script tag is still there');
    assert.match(tag, /\sasync(\s|>)/);
    assert.doesNotMatch(tag, /\sdefer(\s|>)/);
});

test('a login script that arrives after the wait ran out is still picked up', () => {
    const timers = [];
    const listeners = {};
    const script = {
        addEventListener: (name, fn) => { listeners[name] = fn; },
        removeEventListener: (name) => { delete listeners[name]; }
    };
    let sdk = null;
    const ready = [];
    let gaveUp = 0;
    const stop = whenSdkReady({
        getSdk: () => sdk,
        script,
        onReady: (found) => ready.push(found),
        onGiveUp: () => { gaveUp++; },
        maxAttempts: 3,
        setTimer: (fn) => { timers.push(fn); return timers.length; },
        clearTimer: () => {}
    });
    while (timers.length) timers.shift()();
    assert.equal(gaveUp, 1, 'falls back to guest once the wait runs out');
    assert.deepEqual(ready, []);

    sdk = { ready: true };
    listeners.load();
    assert.deepEqual(ready, [sdk]);

    listeners.load?.();
    assert.equal(ready.length, 1, 'reported once');
    stop();
    assert.equal(listeners.load, undefined);
});

test('a login script that is already there is used straight away', () => {
    const sdk = { ready: true };
    const ready = [];
    whenSdkReady({ getSdk: () => sdk, script: null, onReady: (found) => ready.push(found) });
    assert.deepEqual(ready, [sdk]);
});

test('the Chinese converter is built on the first translation, not at launch', () => {
    const translatorPath = require.resolve('../../electron/translator.cjs');
    const openccPath = require.resolve('opencc-js');
    delete require.cache[translatorPath];
    delete require.cache[openccPath];
    const { normalizeTraditional } = require(translatorPath);
    assert.equal(require.cache[openccPath], undefined, 'opencc-js is not loaded by requiring the translator');

    assert.equal(normalizeTraditional('简体字'), '簡體字');
    // Already Traditional: converting again would corrupt it (看表演 → 看錶演).
    assert.equal(normalizeTraditional('我們看表演'), '我們看表演');
    assert.equal(normalizeTraditional(''), '');
    assert.ok(require.cache[openccPath], 'loaded once it was needed');
});

test('the updater and the encoder probe wait until the window is up', () => {
    const main = code('electron/main.cjs');
    const uses = [...main.matchAll(/require\('electron-updater'\)/g)];
    assert.equal(uses.length, 1);
    const start = main.indexOf('function startUpdateChecks(');
    assert.ok(start >= 0, 'startUpdateChecks exists');
    const end = start + main.slice(start).search(/\n\}\s/);
    assert.ok(uses[0].index > start && uses[0].index < end, 'electron-updater is loaded inside startUpdateChecks');
    assert.match(main, /setTimeout\(startUpdateChecks,/);
    assert.doesNotMatch(main, /^\s*startUpdateChecks\(\);/m);

    // Probing spawns ffmpeg (80 MB) while the renderer is still loading.
    assert.doesNotMatch(main, /^ {4}getH264Encoder\(\);/m);
    assert.match(main, /setTimeout\(\(\) => \{? ?getH264Encoder\(\)/);
});

test('tools nobody has opened yet are not part of the first load', () => {
    const app = code('src/App.jsx');
    const lazyOnes = [
        'ScreenshotDialog', 'GifDialog', 'BatchCropDialog', 'CompressDialog', 'AudioDialog',
        'SpeedDialog', 'BatchRenameDialog', 'ConcatDialog', 'PlayUrlDialog', 'BatchCutDialog',
        'PluginsDialog', 'StudyExportDialog', 'ShareDialog', 'TranscriptSearch'
    ];
    for (const name of lazyOnes) {
        assert.doesNotMatch(app, new RegExp(`^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, 'm'), `${name} is imported up front`);
        assert.match(app, new RegExp(`const ${name} = lazyDialog\\(`), `${name} is loaded on demand`);
    }
    // hls.js is a quarter of the viewer and only streams need it.
    assert.doesNotMatch(code('src/features/viewer/VideoViewer.jsx'), /^import .* from 'hls\.js'/m);
});
