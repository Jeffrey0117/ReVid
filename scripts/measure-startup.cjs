// Startup measurement: how long from process start until the window can be
// shown, and how much memory the app holds once it has settled.
//
//   npm run build
//   npx vite preview --port 3001 --strictPort      (in another terminal)
//   npx electron scripts/measure-startup.cjs        (prints one JSON line, then quits)
//
// It runs the real main process against the built renderer, with its own empty
// profile folder, so it never touches (or collides with) the installed ReVid.
const { app } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SETTLE_MS = Number(process.env.REVID_MEASURE_SETTLE_MS) || 4000;
const GIVE_UP_MS = 30000;

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'revid-measure-'));
app.setPath('userData', profileDir);

const startedAt = process.getCreationTime() || Date.now();
const sinceStart = () => Math.round(Date.now() - startedAt);
const marks = {};
let reported = false;

const rendererNumbers = `(() => {
    const nav = performance.getEntriesByType('navigation')[0] || {};
    const paint = Object.fromEntries(
        performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)])
    );
    return {
        firstPaintMs: paint['first-paint'] ?? null,
        firstContentfulPaintMs: paint['first-contentful-paint'] ?? null,
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd || 0),
        loadEventMs: Math.round(nav.loadEventEnd || 0),
        jsHeapMb: Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576)
    };
})()`;

const memoryNumbers = () => {
    const metrics = app.getAppMetrics();
    const mb = (kb) => Math.round(kb / 1024);
    const total = metrics.reduce((sum, m) => sum + (m.memory?.workingSetSize || 0), 0);
    const byType = {};
    for (const m of metrics) {
        byType[m.type] = (byType[m.type] || 0) + mb(m.memory?.workingSetSize || 0);
    }
    return { totalMb: mb(total), processes: metrics.length, byType };
};

const finish = (result) => {
    if (reported) return;
    reported = true;
    process.stdout.write(`REVID_MEASURE ${JSON.stringify(result)}\n`);
    fs.rm(profileDir, { recursive: true, force: true }, () => app.exit(0));
};

app.on('web-contents-created', (_event, contents) => {
    // DevTools opens by itself in development; it would dominate every number.
    contents.openDevTools = () => {};
});

app.once('ready', () => { marks.appReadyMs = sinceStart(); });

app.once('browser-window-created', (_event, win) => {
    marks.windowCreatedMs = sinceStart();
    win.once('ready-to-show', () => { marks.readyToShowMs = sinceStart(); });
    win.webContents.once('did-fail-load', (_e, code, description) => {
        finish({ error: `renderer did not load (${code} ${description}) - is vite preview on 3001?` });
    });
    win.webContents.once('did-finish-load', () => {
        marks.didFinishLoadMs = sinceStart();
        setTimeout(async () => {
            try {
                const renderer = await win.webContents.executeJavaScript(rendererNumbers);
                finish({ main: marks, renderer, memory: memoryNumbers() });
            } catch (e) {
                finish({ error: e?.message || String(e) });
            }
        }, SETTLE_MS);
    });
});

setTimeout(() => finish({ error: 'timed out', main: marks }), GIVE_UP_MS);

require('../electron/main.cjs');
