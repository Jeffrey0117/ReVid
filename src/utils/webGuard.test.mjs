// What a page from the internet may load and may be granted inside the app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const guard = require('../../electron/web-guard.cjs');

test('a course view loads web addresses and nothing else', () => {
    assert.equal(guard.isWebviewSrcAllowed('https://example.com/course/1'), true);
    assert.equal(guard.isWebviewSrcAllowed('http://example.com/'), true);
    assert.equal(guard.isWebviewSrcAllowed(''), true);
    assert.equal(guard.isWebviewSrcAllowed('about:blank'), true);

    for (const bad of [
        'file://attacker-host/share/x.html',
        'file:///C:/Users/me/secret.html',
        '\\\\attacker-host\\share\\x.html',
        'javascript:alert(1)',
        'data:text/html,<script>1</script>',
        'local-video:///C:/x.mp4',
        'smb://attacker-host/share',
        'not a url',
        42
    ]) {
        assert.equal(guard.isWebviewSrcAllowed(bad), false, String(bad));
    }
});

test('a course page is not given the camera, the microphone or anything else it could misuse', () => {
    for (const p of ['media', 'geolocation', 'clipboard-read', 'notifications', 'openExternal',
        'midi', 'midiSysex', 'display-capture', 'hid', 'serial', 'usb', 'idle-detection', 'something-new']) {
        assert.equal(guard.isPermissionAllowed(p, { isGuest: true }), false, p);
    }
});

test('a course page can still play video full screen, with DRM', () => {
    for (const p of ['fullscreen', 'pointerLock', 'mediaKeySystem']) {
        assert.equal(guard.isPermissionAllowed(p, { isGuest: true }), true, p);
    }
});

test('the app\'s own window keeps what it had', () => {
    assert.equal(guard.isPermissionAllowed('clipboard-read', { isGuest: false }), true);
    assert.equal(guard.isPermissionAllowed('media', { isGuest: false }), true);
});

// The decisions above only matter if Electron is told to ask. A stand-in app
// and session show that every session gets both handlers and that a course
// view pointed at a file is stopped before it loads.
function fakeApp() {
    const app = new EventEmitter();
    const session = {
        setPermissionRequestHandler(fn) { this.request = fn; },
        setPermissionCheckHandler(fn) { this.check = fn; }
    };
    return { app, session };
}
const page = (type) => ({ getType: () => type });

function ask(session, wc, permission) {
    let granted;
    session.request(wc, permission, (ok) => { granted = ok; }, { requestingUrl: 'https://course.example/' });
    return granted;
}

test('a course session grants only the short list, whatever kind of page asks', () => {
    const { app, session } = fakeApp();
    guard.install({ app, isAppSession: () => false });
    app.emit('session-created', session);

    assert.equal(ask(session, page('webview'), 'media'), false);
    assert.equal(ask(session, page('webview'), 'fullscreen'), true);
    // A window the course page opened itself is still the course page.
    assert.equal(ask(session, page('window'), 'media'), false);
    assert.equal(ask(session, null, 'media'), false);

    assert.equal(session.check(page('webview'), 'media', 'https://course.example'), false);
    assert.equal(session.check(page('window'), 'media', 'https://course.example'), false);
    assert.equal(session.check(null, 'media', 'http://localhost:31847'), false);
    assert.equal(session.check(page('window'), 'fullscreen', 'https://course.example'), true);
});

test('the app\'s own session keeps what it had', () => {
    const { app, session } = fakeApp();
    guard.install({ app, isAppSession: (s) => s === session });
    app.emit('session-created', session);

    assert.equal(ask(session, page('window'), 'media'), true);
    assert.equal(session.check(page('window'), 'clipboard-read', 'http://localhost:31847'), true);
    assert.equal(session.check(null, 'media', 'http://localhost:31847'), true);
});

test('a course view pointed at a file is stopped before it attaches', () => {
    const { app } = fakeApp();
    guard.install({ app, isAppSession: () => false });
    const contents = new EventEmitter();
    contents.setWindowOpenHandler = () => {};
    app.emit('web-contents-created', {}, contents);

    const attach = (src) => {
        let prevented = false;
        contents.emit('will-attach-webview', { preventDefault: () => { prevented = true; } }, {}, { src });
        return !prevented;
    };
    assert.equal(attach('https://example.com/course'), true);
    assert.equal(attach('file://attacker-host/share/x.html'), false);
});

// A link in the app's own window (a course's address in the info panel) would
// otherwise open a second window in the app's session, where the page is given
// the camera, the microphone, the clipboard and the location without asking.
function appContents(session) {
    const contents = new EventEmitter();
    contents.session = session;
    contents.setWindowOpenHandler = (fn) => { contents.openHandler = fn; };
    return contents;
}

test('a link in the app\'s own window opens no window; a web address goes to the browser', () => {
    const { app, session } = fakeApp();
    const sent = [];
    guard.install({ app, isAppSession: (s) => s === session, openExternal: (url) => { sent.push(url); } });
    const contents = appContents(session);
    app.emit('web-contents-created', {}, contents);

    assert.equal(typeof contents.openHandler, 'function', 'nothing decides what a new window may be');
    assert.deepEqual(contents.openHandler({ url: 'https://course.example/lesson/1' }), { action: 'deny' });
    assert.deepEqual(sent, ['https://course.example/lesson/1']);
});

test('an address that is not the web opens no window and starts no program', () => {
    const { app, session } = fakeApp();
    const sent = [];
    guard.install({ app, isAppSession: (s) => s === session, openExternal: (url) => { sent.push(url); } });
    const contents = appContents(session);
    app.emit('web-contents-created', {}, contents);

    for (const bad of ['file:///C:/Windows/System32/calc.exe', 'file://attacker-host/share/x.html',
        'ms-msdt:/id', 'javascript:alert(1)', 'local-video:///C:/x.mp4', 'about:blank', '', undefined]) {
        assert.deepEqual(contents.openHandler({ url: bad }), { action: 'deny' }, String(bad));
    }
    assert.deepEqual(sent, []);
});

test('a course page may still open its own window, in its own session', () => {
    const { app, session } = fakeApp();
    const sent = [];
    guard.install({ app, isAppSession: (s) => s === session, openExternal: (url) => { sent.push(url); } });
    const contents = appContents({ course: true });
    app.emit('web-contents-created', {}, contents);

    assert.deepEqual(contents.openHandler({ url: 'https://accounts.example/login' }), { action: 'allow' });
    assert.deepEqual(sent, []);
});

test('the app tells the guard how to reach the browser', async () => {
    const { readFile } = await import('node:fs/promises');
    const main = await readFile(new URL('../../electron/main.cjs', import.meta.url), 'utf8');
    assert.match(main, /webGuard\.install\(\{[^}]*openExternal:/s);
});
