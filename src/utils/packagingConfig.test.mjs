// The installer holds only what `build.files` in package.json lets in. Nothing
// here can build an installer, so these read the config and the source: a file
// the main process opens next to itself has to be let in, and a leave-out rule
// must not take a file the packaged app loads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const build = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).build;
const letIn = build.files.filter((rule) => !rule.startsWith('!'));
const leftOut = build.files.filter((rule) => rule.startsWith('!')).map((rule) => rule.slice(1));
const matches = (rel, rule) => path.posix.matchesGlob(rel, rule);
const isLeftOut = (rel) => leftOut.some((rule) => matches(rel, rule));
const isPacked = (rel) =>
    letIn.some((rule) => matches(rel, rule) || rule.startsWith(`${rel}/`)) && !isLeftOut(rel);
const toRel = (file) => path.relative(root, file).split(path.sep).join('/');

// Dev launcher: started by `npm run electron:dev`, never by the packaged app.
const DEV_ONLY = new Set(['start.cjs']);

test('every file the main process opens outside electron/ is in the installer', () => {
    const found = [];
    for (const name of fs.readdirSync(path.join(root, 'electron'))) {
        if (!name.endsWith('.cjs') || DEV_ONLY.has(name)) continue;
        const source = fs.readFileSync(path.join(root, 'electron', name), 'utf8');
        for (const hit of source.matchAll(/__dirname,\s*'\.\.\/([^']+)'/g)) {
            found.push({ from: name, rel: hit[1] });
        }
    }
    // The scan still sees the paths it was written for.
    assert.ok(found.some((f) => f.rel === 'revid.png'), 'the window icon path is still found');
    assert.ok(found.some((f) => f.rel.startsWith('dist')), 'the renderer path is still found');
    for (const { from, rel } of found) {
        assert.ok(isPacked(rel), `${from} opens ../${rel}, which build.files does not pack`);
    }
});

test('no leave-out rule takes a file the packaged app loads', () => {
    const updater = createRequire(require.resolve('electron-updater'));
    const loaded = [
        require.resolve('opencc-js'),
        // opencc-js is "type": "module"; this file is what makes its umd build load with require().
        path.join(path.dirname(require.resolve('opencc-js')), 'package.json'),
        require.resolve('ffmpeg-static'),
        require.resolve('family-kit'),
        require.resolve('electron-updater'),
        updater.resolve('js-yaml'),
        updater.resolve('builder-util-runtime'),
        path.join(root, 'electron', 'main.cjs'),
        path.join(root, 'electron', 'preload.cjs'),
    ];
    for (const file of loaded) {
        assert.ok(fs.existsSync(file), `${toRel(file)} exists`);
        assert.equal(isLeftOut(toRel(file)), false, `${toRel(file)} is left out of the installer`);
    }
});

test('the installer keeps the browser texts for every language the app has', () => {
    // Without the list every one of Chromium's 55 language files ships (about 50 MB installed).
    const kept = build.electronLanguages || [];
    const uiLanguages = fs.readdirSync(path.join(root, 'src', 'i18n'))
        .filter((name) => /^[a-z]{2}(-[A-Z]{2})?\.js$/.test(name))
        .map((name) => name.replace(/\.js$/, ''));
    assert.ok(uiLanguages.length >= 2, 'the app languages are still found');
    for (const lang of uiLanguages) {
        const locale = lang === 'en' ? 'en-US' : lang;
        assert.ok(kept.includes(locale), `${locale} is kept for the app language ${lang}`);
    }
});
