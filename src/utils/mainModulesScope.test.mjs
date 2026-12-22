// Nothing bundles or lints electron/, so a name that was left behind when
// code moved between modules only fails once that line runs in the real app.
// This parses every main-process module and reports any name it uses without
// declaring or requiring it — lowercase ones included, which the capitalised
// check in unboundNames.test.mjs cannot see.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = path.join(root, 'electron');

// What node (and, for preload.cjs, the page) provides without a require.
const PROVIDED = new Set([
    'require', 'module', 'exports', '__dirname', '__filename', 'process', 'console', 'Buffer', 'globalThis',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'queueMicrotask',
    'Promise', 'JSON', 'Math', 'Date', 'Object', 'Array', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol',
    'Number', 'String', 'Boolean', 'BigInt', 'RegExp', 'Error', 'TypeError', 'RangeError', 'Proxy', 'Reflect', 'Intl',
    'undefined', 'NaN', 'Infinity', 'isNaN', 'isFinite', 'parseInt', 'parseFloat',
    'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI',
    'URL', 'URLSearchParams', 'fetch', 'AbortController', 'AbortSignal', 'TextDecoder', 'TextEncoder',
    'ArrayBuffer', 'DataView', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
    'Float32Array', 'Float64Array', 'structuredClone', 'performance', 'atob', 'btoa',
    'Response', 'Request', 'Headers', 'Blob', 'FormData'
]);
const PAGE = new Set(['window', 'document', 'navigator', 'location', 'localStorage']);

export function undeclaredNames(source, { page = false } = {}) {
    const ast = parser.parse(source, { sourceType: 'script', allowReturnOutsideFunction: true });
    let names = [];
    traverse(ast, {
        Program(program) {
            names = Object.keys(program.scope.globals)
                .filter(name => !PROVIDED.has(name) && !(page && PAGE.has(name)));
        }
    });
    return names;
}

test('a name left behind by a move is reported', () => {
    const moved = `
const { ipcMain } = require('electron');
function registerThing() {
    ipcMain.handle('thing', () => library.read(folder));
}
module.exports = { registerThing };
`;
    assert.deepEqual(undeclaredNames(moved), ['library', 'folder']);
});

test('parameters, locals and requires are not', () => {
    const fine = `
const fs = require('fs');
function register({ getMainWindow }) {
    const win = getMainWindow();
    for (const name of fs.readdirSync('.')) win.webContents.send('name', name);
}
module.exports = { register };
`;
    assert.deepEqual(undeclaredNames(fine), []);
});

test('no main-process module uses a name it never declared', () => {
    const offenders = [];
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.cjs'))) {
        const missing = undeclaredNames(fs.readFileSync(path.join(dir, name), 'utf8'), { page: name === 'preload.cjs' });
        if (missing.length) offenders.push(`${name}: ${missing.join(', ')}`);
    }
    assert.deepEqual(offenders, [], `\n${offenders.join('\n')}`);
});
