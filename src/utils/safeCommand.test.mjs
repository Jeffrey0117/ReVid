// A program started by name must come from PATH, never from the folder the
// app happened to be started in (which is the folder of the video opened).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findOnPath, leaveLaunchFolder } = require('../../electron/safe-command.cjs');

const on = (...files) => (file) => files.includes(file);

test('finds a program in a PATH folder and returns its full path', () => {
    const found = findOnPath('node', {
        platform: 'win32',
        env: { Path: 'C:\\Windows;C:\\Program Files\\nodejs' },
        exists: on('C:\\Program Files\\nodejs\\node.exe')
    });
    assert.equal(found, 'C:\\Program Files\\nodejs\\node.exe');
});

test('never answers with the current folder, however PATH spells it', () => {
    // The planted file is "there" for any relative lookup.
    const planted = (file) => !path.win32.isAbsolute(file) || file.startsWith('C:\\Videos\\Shared');
    for (const Path of ['', '.', ';', '.;', 'bin;.\\tools', ';;C:\\Windows']) {
        assert.equal(findOnPath('node', { platform: 'win32', env: { Path }, exists: planted }), null, JSON.stringify(Path));
    }
});

test('does not accept a name that is already a path', () => {
    const anything = () => true;
    assert.equal(findOnPath('.\\node', { platform: 'win32', env: { Path: 'C:\\Windows' }, exists: anything }), null);
    assert.equal(findOnPath('../node', { platform: 'linux', env: { PATH: '/usr/bin' }, exists: anything }), null);
});

test('only what starts without a shell: a .cmd next to nothing else is not it', () => {
    const found = findOnPath('claude', {
        platform: 'win32',
        env: { Path: 'C:\\npm' },
        exists: on('C:\\npm\\claude.cmd')
    });
    assert.equal(found, null);
});

test('works the same on mac and linux', () => {
    const found = findOnPath('claude', {
        platform: 'linux',
        env: { PATH: ':.:/usr/local/bin' },
        exists: on('/usr/local/bin/claude')
    });
    assert.equal(found, '/usr/local/bin/claude');
});

test('on mac and linux a file that cannot be run is passed over for one that can', async () => {
    if (process.platform === 'win32') return;   // run permission is a posix idea
    const fs = await import('node:fs');
    const os = await import('node:os');
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'revid-path-'));
    const first = path.join(base, 'a');
    const second = path.join(base, 'b');
    fs.mkdirSync(first); fs.mkdirSync(second);
    fs.writeFileSync(path.join(first, 'tool'), '', { mode: 0o644 });
    fs.writeFileSync(path.join(second, 'tool'), '', { mode: 0o755 });
    try {
        assert.equal(findOnPath('tool', { env: { PATH: `${first}:${second}` } }), path.join(second, 'tool'));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('leaving the launch folder moves to the app folder and keeps the opened file findable', () => {
    const moves = [];
    const launch = path.resolve('videos', 'shared');
    const exe = path.resolve('apps', 'ReVid', 'ReVid.exe');
    const argv = leaveLaunchFolder({
        argv: [exe, '--flag', 'movie.mp4', path.resolve('other', 'a.revid'), 'not-a-file'],
        cwd: launch,
        execPath: exe,
        chdir: (dir) => moves.push(dir),
        exists: (file) => file === path.join(launch, 'movie.mp4')
    });
    assert.deepEqual(moves, [path.dirname(exe)]);
    assert.deepEqual(argv, [exe, '--flag', path.join(launch, 'movie.mp4'), path.resolve('other', 'a.revid'), 'not-a-file']);
});
