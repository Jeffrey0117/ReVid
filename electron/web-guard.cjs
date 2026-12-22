// What a page from the internet may do inside this app.
//
// Theater mode loads whatever course site the user adds, and a .revid file or
// a synced record can add one without the user typing it. Two things are
// decided here, apart from Electron so they can be tested:
//   - which addresses a course view may load at all
//   - which browser permissions such a page is given
//
// Electron's own defaults are "load anything" and "grant everything".

// Only the web. file: reaches the disk and, as a UNC path on Windows, makes
// the machine sign in to whatever server the address names.
function isWebUrl(value) {
    if (typeof value !== 'string') return false;
    let parsed;
    try { parsed = new URL(value.trim()); } catch (e) { return false; }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

// An empty view is fine; it is what a webview is before it is given a course.
function isWebviewSrcAllowed(src) {
    if (src === undefined || src === null || src === '' || src === 'about:blank') return true;
    return isWebUrl(src);
}

// What a course page gets without being asked. Playing video needs these;
// nothing else is granted, so a page cannot switch on the camera or the
// microphone, read the clipboard, locate the machine, or start other programs
// through a link handler.
const GUEST_PERMISSIONS = new Set([
    'fullscreen',
    'pointerLock',
    'mediaKeySystem',
    'clipboard-sanitized-write',
    'storage-access',
    'top-level-storage-access'
]);

// isGuest: the request comes from a course page, not from the app itself.
function isPermissionAllowed(permission, { isGuest }) {
    if (!isGuest) return true;
    return GUEST_PERMISSIONS.has(permission);
}

// Wires the two decisions into Electron. isAppSession(session) says whether a
// session is the app's own.
//
// The line is drawn by session, not by kind of page: the app's window lives in
// its own session, every course platform in another. A window that a course
// page opens for itself is not a course view any more, but it is still in the
// course's session — so it stays on the short list too.
function install({ app, isAppSession }) {
    const guard = (ses) => {
        // Asked each time rather than once: while a session is being created
        // is too early to tell which one it is.
        const isGuest = () => !isAppSession(ses);
        ses.setPermissionRequestHandler((_webContents, permission, callback) => {
            callback(isPermissionAllowed(permission, { isGuest: isGuest() }));
        });
        ses.setPermissionCheckHandler((_webContents, permission) => (
            isPermissionAllowed(permission, { isGuest: isGuest() })
        ));
    };

    // Every course platform has its own session, made when first used.
    app.on('session-created', guard);

    app.on('web-contents-created', (_event, contents) => {
        contents.on('will-attach-webview', (event, _webPreferences, params) => {
            if (!isWebviewSrcAllowed(params.src)) event.preventDefault();
        });
    });

    return { guard };
}

module.exports = { isWebUrl, isWebviewSrcAllowed, isPermissionAllowed, GUEST_PERMISSIONS, install };
