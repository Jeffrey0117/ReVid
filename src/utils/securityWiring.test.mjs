// The guards are small tested functions, but they protect nothing unless the
// app calls them. There is no way to start Electron in a test here, so these
// read the source and check the calls are still in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// Comments explain the old behaviour in words that would match; look at code only.
const code = (rel) => read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('no program is started by bare name', () => {
    const dir = path.join(root, 'electron');
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.cjs'))) {
        const source = code(path.join('electron', name));
        for (const m of source.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*(['"`])([^'"`\\/]+)\1/g)) {
            offenders.push(`${name}: ${m[0]}`);
        }
    }
    assert.deepEqual(offenders, []);
});

test('the main process installs the page guard and steps out of the launch folder', () => {
    const main = code('electron/main.cjs');
    assert.match(main, /webGuard\.install\(\s*\{\s*app\b/);
    assert.match(main, /process\.argv\s*=\s*leaveLaunchFolder\(/);
});

test('a course view only ever loads a checked address', () => {
    const view = code('src/features/theater/CourseWebview.jsx');
    assert.match(view, /src=\{isSafeCourseUrl\(url\) \? url : 'about:blank'\}/);
    assert.doesNotMatch(view, /src=\{url\}/);
});

test('a backup is imported through the per-course check', () => {
    const hook = code('src/hooks/useWebTheater.js');
    assert.match(hook, /courses:\s*revidListToCourses\(/);
});
