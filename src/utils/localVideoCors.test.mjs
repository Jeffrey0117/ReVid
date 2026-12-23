// The player's <video> and the thumbnail <video> both ask for their file with
// crossOrigin = 'anonymous' (the glow canvas and the thumbnail canvas read
// pixels back). From Electron 45 on, webSecurity: false no longer waves such a
// request through to a custom scheme: local-video:// has to be registered as
// CORS-enabled, or every local video fails with "Format error" and every
// thumbnail stays a spinner. Electron cannot be started in a test here, so this
// reads the source, like startupWiring.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const code = (rel) => fs.readFileSync(path.join(root, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const asksWithCors = (rel) => /\.crossOrigin\s*=\s*['"]anonymous['"]/.test(code(rel));

test('local video is asked for cross-origin, so its scheme allows it', () => {
    const askers = ['src/features/viewer/VideoViewer.jsx', 'src/utils/videoThumbnails.js']
        .filter(asksWithCors);
    if (!askers.length) return; // nothing asks any more: the privilege is not needed

    const registration = code('electron/main.cjs')
        .match(/registerSchemesAsPrivileged\(\[[\s\S]*?\]\)/)?.[0] || '';
    const localVideo = registration.match(/\{\s*scheme:\s*'local-video'[\s\S]*?\}\s*\}/)?.[0] || '';
    assert.ok(localVideo, 'local-video is still registered as a privileged scheme');
    assert.match(
        localVideo,
        /corsEnabled:\s*true/,
        `${askers.join(' and ')} load local-video:// with crossOrigin; without corsEnabled the request is refused`
    );
});
