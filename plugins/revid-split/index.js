// --- ReVid plugin: 分頻同步播放 ----------------------------------------------
// Several ReVid windows play the same video in step, each through its own
// speaker, each with its own share of the sound: a subwoofer gets the lows,
// a small speaker gets the voice.
//
// One machine turns on the LAN share; its address is the meeting point
// (electron/party-routes.cjs). Every machine syncs its clock to that one,
// follows "from server time `at`, the video is at `position`", and keeps
// itself there by nudging playbackRate — seeking only when far off.

const RESYNC_MS = 30000;      // sound-card clocks drift a few ms a minute
const TICK_MS = 500;          // how often to compare against where we should be
const SUPPRESS_MS = 600;      // our own play/pause/seek must not echo back as a command
const FREQ_MIN = 60;
const FREQ_MAX = 300;
const MANUAL_MAX = 300;
const VOLUME_MAX = 2;          // 200%: a small speaker often needs more than it has

// --- pure helpers (exported for tests) ---------------------------------------

function expectedPosition(state, serverNow) {
    if (!state.playing || serverNow <= state.at) return state.position;
    return state.position + (serverNow - state.at) / 1000;
}

// The sample with the shortest round trip has the least room for asymmetry,
// so it gives the best offset (the NTP trick).
function pickOffset(samples) {
    if (!samples.length) return null;
    const best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    return best.offset;
}

// diff = how far ahead of where it should be this machine sounds, in seconds.
function decideCorrection(diff) {
    const abs = Math.abs(diff);
    if (abs > 0.25) return { action: 'seek' };
    if (abs > 0.012) {
        const nudge = Math.max(-0.04, Math.min(0.04, diff * 0.8));
        return { action: 'rate', rate: 1 - nudge };
    }
    return { action: 'rate', rate: 1 };
}

// "http://192.168.1.5:31848/?k=abc" → { origin, token }, or null.
function parseShareUrl(text) {
    try {
        const u = new URL(String(text || '').trim());
        const token = u.searchParams.get('k');
        if (!/^https?:$/.test(u.protocol) || !token) return null;
        return { origin: u.origin, token };
    } catch (e) {
        return null;
    }
}

function clamp(v, lo, hi, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
}

// --- the page agent ------------------------------------------------------------
// YouTube's own player keeps its sound out of reach, so while splitting, the
// theater opens YouTube as a web page instead. This function is injected into
// that page as source text (it must not use anything from outside itself; the
// two helpers it needs are passed in the same way). It filters and steers the
// page's <video>; the plugin, on the ReVid side, does all the networking and
// hands it the shared state with update(). Local play/pause/seek go back as
// console lines starting with REPORT_PREFIX.
const REPORT_PREFIX = '__REVID_SPLIT__';

function pageAgent(expectedPos, decide) {
    if (window.__revidSplit) return;
    var SUPPRESS_MS = 600;
    var cfg = { role: 'full', freq: 120, volume: 1, manualMs: 0, offset: 0, remote: null, connected: false, host: false };
    var lastSeq = null;
    var announced = false;   // this page told the others "I'm on a new video"
    var suppressUntil = 0, skipTicks = 0, justSeeked = false, seekLead = 0.08, lastDiffMs = null;
    var startTimer = null;
    var audio = { el: null, role: 'full', nodes: [], vol: null };
    var bound = null;
    var now = function () { return performance.timeOrigin + performance.now(); };
    var findVideo = function () {
        return document.querySelector('video.html5-main-video') || document.querySelector('video');
    };
    // YouTube plays ads in the same element; leave those alone.
    var inAd = function () { return Boolean(document.querySelector('.ad-showing')); };
    var videoId = function () {
        try {
            var u = new URL(location.href);
            return u.searchParams.get('v') || (u.hostname + u.pathname);
        } catch (e) { return ''; }
    };
    var quietly = function (fn) { suppressUntil = performance.now() + SUPPRESS_MS; fn(); };
    var latency = function () {
        var ctx = window.__revidAudioCtx;
        return ctx ? (ctx.outputLatency || 0) + (ctx.baseLatency || 0) : 0;
    };

    // Shares ReVid's volume-boost graph (source → gain → speakers) if it
    // exists, since an element can only ever have one MediaElementSource.
    function graph(v) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!window.__revidAudioCtx) window.__revidAudioCtx = new AC();
        var ctx = window.__revidAudioCtx;
        if (ctx.state === 'suspended') ctx.resume();
        if (window.__revidSourceEl !== v) {
            window.__revidSource = ctx.createMediaElementSource(v);
            window.__revidGain = ctx.createGain();
            window.__revidSource.connect(window.__revidGain);
            window.__revidGain.connect(ctx.destination);
            window.__revidSourceEl = v;
        }
        return ctx;
    }

    function wire(v) {
        var needed = cfg.role !== 'full' || cfg.volume !== 1;
        if (audio.el === v && audio.role === cfg.role && (audio.vol || !needed)) {
            audio.nodes.forEach(function (n) { if (n.frequency) n.frequency.value = cfg.freq; });
            if (audio.vol) audio.vol.gain.value = cfg.volume;
            return;
        }
        if (!needed && !audio.el) return; // never split: leave the page untouched
        try {
            var ctx = graph(v);
            var src = window.__revidSource;
            src.disconnect();
            audio.nodes.forEach(function (n) { try { n.disconnect(); } catch (e) { /* gone */ } });
            var nodes = [];
            if (cfg.role !== 'full') {
                var type = cfg.role === 'bass' ? 'lowpass' : 'highpass';
                nodes = [0, 1].map(function () {
                    return new BiquadFilterNode(ctx, { type: type, frequency: cfg.freq, Q: 0.707 });
                });
            }
            var vol = null;
            if (needed) {
                vol = ctx.createGain();
                vol.gain.value = cfg.volume;
                nodes.push(vol);
            }
            var at = src;
            nodes.forEach(function (n) { at = at.connect(n); });
            at.connect(window.__revidGain);
            audio = { el: v, role: cfg.role, nodes: nodes, vol: vol };
        } catch (e) {
            console.warn('[revid-split] audio', e && e.message);
        }
    }

    function report(action, v) {
        if (!cfg.connected || inAd() || performance.now() < suppressUntil) return;
        // Freshly opened on the shared video: its autoplay is not a command.
        // (On a different video it is: someone picked something new.)
        if (lastSeq === null && cfg.remote && cfg.remote.video === videoId()) return;
        if (alreadyShared(action, v)) return;
        // Only the host moves everyone to another video.
        if (!cfg.host && cfg.remote && cfg.remote.video && cfg.remote.video !== videoId()) return;
        console.log('__REVID_SPLIT__' + JSON.stringify({ action: action, position: v.currentTime, video: videoId() }));
    }

    // Positions in the shared state only mean something for the same video.
    // An empty name is the fresh state nobody has played anything in yet.
    function sameVideo(s) { return !s.video || s.video === videoId(); }

    // What the page did already matches the shared state: it is this page
    // following it (a seek over the network can end seconds later), not
    // someone's choice. Sending it back starts a loop between the machines.
    function alreadyShared(action, v) {
        var s = cfg.remote;
        if (!s || !s.video || !sameVideo(s)) return false;
        var serverNow = now() + cfg.offset;
        if (action === 'play') return s.playing;
        if (action === 'pause') return !s.playing || serverNow < s.at;
        var expected = s.playing ? expectedPos(s, Math.max(serverNow, s.at)) : s.position;
        return Math.abs(v.currentTime - expected) < 1.5;
    }

    function bind(v) {
        if (bound === v) return;
        bound = v;
        v.addEventListener('play', function () { report('play', v); });
        v.addEventListener('pause', function () { report('pause', v); });
        v.addEventListener('seeked', function () { report('seek', v); });
    }

    function follow(v, s) {
        clearTimeout(startTimer);
        v.playbackRate = 1;
        lastDiffMs = null;
        if (!s.playing) {
            quietly(function () {
                v.pause();
                if (Math.abs(v.currentTime - s.position) > 0.05) v.currentTime = s.position;
            });
            return;
        }
        var serverNow = now() + cfg.offset;
        if (serverNow < s.at) {
            quietly(function () { v.pause(); v.currentTime = s.position; });
            var wait = s.at - serverNow - latency() * 1000 + cfg.manualMs;
            startTimer = setTimeout(function () { quietly(function () { v.play(); }); }, Math.max(0, wait));
        } else {
            quietly(function () { v.currentTime = expectedPos(s, serverNow) + seekLead; v.play(); });
            justSeeked = true;
        }
        skipTicks = 2;
    }

    function tick() {
        var v = findVideo();
        var s = cfg.remote;
        if (!v || !s || !cfg.connected || !s.playing || v.paused || inAd() || !sameVideo(s)) return;
        var serverNow = now() + cfg.offset;
        if (serverNow < s.at) return;
        if (skipTicks > 0) { skipTicks--; return; }
        var diff = (v.currentTime - latency()) - (expectedPos(s, serverNow) - cfg.manualMs / 1000);
        lastDiffMs = Math.round(diff * 1000);
        var fix = decide(diff);
        if (fix.action === 'seek') {
            quietly(function () { v.currentTime = v.currentTime - diff + seekLead; });
            skipTicks = 1;
            justSeeked = true;
        } else {
            if (justSeeked && Math.abs(diff) < 1) seekLead = Math.max(0, Math.min(0.5, seekLead - diff));
            justSeeked = false;
            v.playbackRate = fix.rate;
        }
    }

    setInterval(tick, 500);

    window.__revidSplit = {
        update: function (next) {
            cfg = Object.assign({}, cfg, next);
            var v = findVideo();
            if (!v) return;
            bind(v);
            wire(v);
            if (!cfg.connected) { clearTimeout(startTimer); v.playbackRate = 1; lastSeq = null; return; }
            var s = cfg.remote;
            if (!s) return;
            if (!sameVideo(s)) {
                // A page that has never followed anything and is on another
                // video got there by someone's choice (they picked it here):
                // announce it, and the others come here. A page that was
                // following just waits; ReVid moves it to the new video.
                if (cfg.host && lastSeq === null && !announced && !inAd()) {
                    announced = true;
                    console.log('__REVID_SPLIT__' + JSON.stringify({
                        action: v.paused ? 'pause' : 'play', position: v.currentTime, video: videoId()
                    }));
                }
                return;
            }
            if (s.seq !== lastSeq) {
                lastSeq = s.seq;
                if (!inAd()) follow(v, s);
            }
        },
        status: function () {
            var v = findVideo();
            return {
                video: videoId(), diffMs: lastDiffMs, ad: inAd(), hasVideo: Boolean(v),
                bound: Boolean(v) && bound === v
            };
        }
    };
}

const AGENT_SRC = `(${pageAgent})(${expectedPosition}, ${decideCorrection});`;

// --- state -------------------------------------------------------------------

let api = null;
let prefs = { role: 'full', freq: 120, volume: 1, manualMs: 0, url: '', autoConnect: false };
let audio = { slot: null, filters: [], vol: null };
let link = { events: null, origin: '', token: '', offset: 0, remote: null, status: '未連線', isHost: false };
// The stream this machine was told to open, so it is opened once, not every tick.
let opening = null;
// The last shared YouTube video this machine went to. It follows a video
// once, when it becomes the shared one; after that a local move wins.
let followedVideo = null;
let timers = { tick: null, resync: null, start: null };
let suppressUntil = 0;
let seekLead = 0.08;           // seeking stalls playback a little; learned as we go
let skipTicks = 0;
let justSeeked = false;     // the next measurement tells us what that seek really cost
let lastDiffMs = null;
let ui = { rerender: null, statusEl: null };
// The theater's web page, when YouTube (or a course site) is playing in one.
// While it is open, it is what follows the shared state, not the viewer.
let page = { handle: null, offConsole: null, status: null };

const now = () => performance.timeOrigin + performance.now();
const save = () => api?.storage?.set('prefs', prefs);

// --- audio: one speaker gets the lows, the other the rest --------------------

function unwire() {
    const route = audio.slot?.route;
    for (const f of audio.filters) { try { f.disconnect(); } catch (e) { /* gone */ } }
    audio.filters = [];
    audio.vol = null;
    if (route) {
        try { route.input.disconnect(); } catch (e) { /* not connected */ }
        try { route.input.connect(route.output); } catch (e) { /* gone */ }
    }
}

function wireAudio() {
    const route = audio.slot?.route;
    if (!route) return;
    unwire();
    if (prefs.role === 'full' && prefs.volume === 1) return;
    const ctx = audio.slot.context;
    const type = prefs.role === 'bass' ? 'lowpass' : 'highpass';
    // Two 12 dB/oct stages at Q 0.707: close to a 24 dB/oct Linkwitz-Riley,
    // so the two speakers add back up flat around the crossover.
    const make = () => new BiquadFilterNode(ctx, { type, frequency: prefs.freq, Q: 0.707 });
    const vol = ctx.createGain();
    vol.gain.value = prefs.volume;
    audio.filters = prefs.role === 'full' ? [vol] : [make(), make(), vol];
    audio.vol = vol;
    try {
        route.input.disconnect();
        let at = route.input;
        for (const node of audio.filters) at = at.connect(node);
        at.connect(route.output);
    } catch (e) {
        api.log('could not wire the filters', e);
        unwire();
    }
}

function setFreq(freq) {
    prefs = { ...prefs, freq };
    for (const f of audio.filters) {
        if (f.frequency) f.frequency.setTargetAtTime(freq, f.context.currentTime, 0.02);
    }
}

// This speaker's own loudness: the sub and the small speaker rarely match.
function setVolume(volume) {
    prefs = { ...prefs, volume };
    if (audio.vol) audio.vol.gain.setTargetAtTime(volume, audio.vol.context.currentTime, 0.02);
    else wireAudio();
}

function outputLatency() {
    const ctx = audio.slot?.context;
    if (!ctx) return 0;
    return (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
}

// --- talking to the meeting point --------------------------------------------

const partyUrl = (path) => `${link.origin}/api/party/${path}?k=${encodeURIComponent(link.token)}`;

async function syncClock(n = 10) {
    const samples = [];
    for (let i = 0; i < n; i++) {
        const t0 = now();
        try {
            const r = await fetch(partyUrl('time'), { cache: 'no-store' });
            const { t } = await r.json();
            const t1 = now();
            samples.push({ rtt: t1 - t0, offset: t - (t0 + t1) / 2 });
        } catch (e) { /* one lost sample is fine */ }
    }
    const offset = pickOffset(samples);
    if (offset !== null) link = { ...link, offset };
    pushToPage();
}

async function sendCommand(action, position, video, localPath) {
    if (!link.origin) return;
    const body = JSON.stringify({
        action, position: Math.max(0, Number(position) || 0), video: video || '',
        // Only the share's own machine can resolve this to something the
        // others can stream; anywhere else the server ignores it.
        path: localPath || ''
    });
    try {
        // text/plain: no CORS preflight needed.
        await fetch(partyUrl('cmd'), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
    } catch (e) {
        setStatus('送不出去,檢查連線');
    }
}

function setStatus(text) {
    link = { ...link, status: text };
    if (ui.statusEl) ui.statusEl.textContent = text;
}

function describe() {
    const r = link.remote;
    if (!r) return link.status;
    const ps = page.handle ? page.status : null;
    if (page.handle && ps && !ps.hasVideo) return '已連線 · 網頁裡還沒有影片';
    if (ps?.ad) return '已連線 · 廣告中,等它播完';
    const mine = page.handle ? ps?.video : api.player.getSourceName();
    const diffMs = page.handle ? (ps?.diffMs ?? null) : lastDiffMs;
    if (r.video && mine && r.video !== mine) return `片子不同:對方在播「${r.video}」`;
    if (!r.playing) return '已連線 · 暫停中';
    return diffMs === null ? '已連線 · 播放中' : `已連線 · 誤差 ${diffMs} ms`;
}

// --- following the shared state ----------------------------------------------

function quietly(fn) {
    suppressUntil = performance.now() + SUPPRESS_MS;
    fn();
}

// --- the theater's web page ---------------------------------------------------

function pushToPage() {
    if (!page.handle) return;
    const cfg = {
        role: prefs.role, freq: prefs.freq, volume: prefs.volume, manualMs: prefs.manualMs,
        offset: link.offset, remote: link.remote, connected: Boolean(link.origin), host: link.isHost
    };
    const js = AGENT_SRC + '\nwindow.__revidSplit && window.__revidSplit.update(' + JSON.stringify(cfg) + ');';
    page.handle.exec(js).catch(() => { /* page navigating; the next dom-ready re-offers it */ });
}

function pollPage() {
    if (!page.handle) return;
    page.handle.exec('window.__revidSplit ? window.__revidSplit.status() : null')
        .then((st) => {
            // No agent (a navigation wiped it), a <video> it has not taken
            // hold of yet (YouTube adds the player after the page loads), or a
            // different video (YouTube moved on in place): push again.
            const changed = !st || !st.bound || st.video !== page.status?.video;
            page = { ...page, status: st };
            if (changed) pushToPage();
            if (ui.statusEl) ui.statusEl.textContent = describe();
        })
        .catch(() => {});
}

function onPage(handle) {
    page.offConsole?.();
    // A different page (or a reload): what it shows is unknown until polled.
    page = { handle: handle || null, offConsole: null, status: null };
    if (!handle) return;
    page.offConsole = handle.onConsole((msg) => {
        if (typeof msg !== 'string' || !msg.startsWith(REPORT_PREFIX)) return;
        try {
            const r = JSON.parse(msg.slice(REPORT_PREFIX.length));
            if (!['play', 'pause', 'seek'].includes(r.action)) return;
            const shared = link.remote?.video;
            if (!link.isHost && shared && r.video !== shared) return; // only the host changes the video
            sendCommand(r.action, r.position, r.video);
        } catch (e) { /* not ours */ }
    });
    pushToPage();
}

// YouTube must open as a web page whenever this machine is splitting or
// following; otherwise the theater stays the way it always was.
function updateWebPreference() {
    api?.player.preferWebPage(prefs.role !== 'full' || Boolean(link.origin));
}

function streamUrl(src) {
    const q = new URLSearchParams({ k: link.token, folder: src.folder || '', name: src.name });
    return `${link.origin}/api/video?${q}`;
}

function isPlayingStream(src) {
    try {
        const u = new URL(api.player.getSource());
        return u.origin === link.origin && u.searchParams.get('name') === src.name
            && (u.searchParams.get('folder') || '') === (src.folder || '');
    } catch (e) {
        return false;
    }
}

// The host plays a file from its shared folder: everyone else streams that
// same file from it, instead of needing their own copy. Returns true while
// the stream is still being opened (follow it once it is).
function followStream(state) {
    const src = state.src;
    if (!src || link.isHost || page.handle) return false;
    if (isPlayingStream(src) && api.player.getDuration() > 0) {
        opening = null;
        return false;
    }
    const url = streamUrl(src);
    if (opening !== url) {
        opening = url;
        // The viewer autoplays what it opens; that is not a command.
        suppressUntil = performance.now() + 4000;
        api.player.openUrl(url);
        setStatus(`開啟主機的「${src.name}」…`);
    }
    return true;
}

// Someone is playing a YouTube video: the shared state names it by its id.
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

// Open the same YouTube video here if this machine is on anything else.
// Returns true while that is still happening (follow it once it is open).
function followWebVideo(state) {
    if (state.src || !YOUTUBE_ID.test(state.video || '')) return false;
    if (page.handle && page.status?.video === state.video) {
        opening = null;
        followedVideo = state.video;
        return false;
    }
    // Already went to this one, and this page has moved on since: that move
    // is being announced to the others, so do not drag it back.
    if (followedVideo === state.video) return false;
    if (page.handle && !page.status) return true; // page still loading: wait to see what it is
    const url = `https://www.youtube.com/watch?v=${state.video}`;
    if (opening !== url) {
        opening = url;
        api.player.openUrl(url);
        setStatus('打開同一支 YouTube…');
    }
    return true;
}

function applyRemote(state) {
    link = { ...link, remote: state };
    if (followWebVideo(state)) return;
    if (page.handle) { pushToPage(); setStatus(describe()); return; }
    if (followStream(state)) return;
    clearTimeout(timers.start);
    api.player.setRate(1);
    lastDiffMs = null;

    if (!state.playing) {
        quietly(() => {
            api.player.pause();
            if (Math.abs(api.player.getCurrentTime() - state.position) > 0.05) api.player.seek(state.position);
        });
        setStatus(describe());
        return;
    }

    const serverNow = now() + link.offset;
    if (serverNow < state.at) {
        // Not started yet: park at the start and go on the beat.
        quietly(() => { api.player.pause(); api.player.seek(state.position); });
        const wait = state.at - serverNow - outputLatency() * 1000 + prefs.manualMs;
        timers.start = setTimeout(() => quietly(() => api.player.play()), Math.max(0, wait));
    } else {
        // Joined late: jump to where everyone else is.
        quietly(() => {
            api.player.seek(expectedPosition(state, serverNow) + seekLead);
            api.player.play();
        });
        justSeeked = true;
    }
    skipTicks = 2;
    setStatus(describe());
}

function tick() {
    const r = link.remote;
    if (r && followWebVideo(r)) { pollPage(); return; }
    if (page.handle) { pollPage(); return; }
    // A stream that just finished opening: now line it up.
    if (r && opening && !followStream(r)) { applyRemote(r); return; }
    if (!r || !r.playing || api.player.isPaused()) return;
    const serverNow = now() + link.offset;
    if (serverNow < r.at) return;
    if (skipTicks > 0) { skipTicks--; return; }

    const heard = api.player.getCurrentTime() - outputLatency();
    const target = expectedPosition(r, serverNow) - prefs.manualMs / 1000;
    const diff = heard - target;
    lastDiffMs = Math.round(diff * 1000);

    const fix = decideCorrection(diff);
    if (fix.action === 'seek') {
        quietly(() => api.player.seek(api.player.getCurrentTime() - diff + seekLead));
        skipTicks = 1;
        justSeeked = true;
    } else {
        // A seek that lands behind means seeking costs more than we assumed:
        // learn it, so the next one lands closer.
        if (justSeeked && Math.abs(diff) < 1) seekLead = clamp(seekLead - diff, 0, 0.5, seekLead);
        justSeeked = false;
        api.player.setRate(fix.rate);
    }
    if (ui.statusEl) ui.statusEl.textContent = describe();
}

function onLocal(action) {
    if (page.handle || performance.now() < suppressUntil || !link.origin) return;
    sendCommand(action, api.player.getCurrentTime(), api.player.getSourceName(), api.player.getSourcePath());
}

function disconnect() {
    link.events?.close();
    clearInterval(timers.tick);
    clearInterval(timers.resync);
    clearTimeout(timers.start);
    timers = { tick: null, resync: null, start: null };
    link = { events: null, origin: '', token: '', offset: 0, remote: null, status: '未連線', isHost: false };
    opening = null;
    followedVideo = null;
    api?.player.setRate(1);
    lastDiffMs = null;
    pushToPage();
    updateWebPreference();
}

async function connect(url) {
    const parsed = parseShareUrl(url);
    if (!parsed) { setStatus('網址不對,要貼區網分享的完整網址'); return; }
    disconnect();
    const own = parseShareUrl(await api.lan.getShareUrl());
    link = { ...link, ...parsed, status: '連線中…', isHost: Boolean(own && own.token === parsed.token) };
    opening = null;
    prefs = { ...prefs, url, autoConnect: true };
    save();
    setStatus('對時中…');
    await syncClock();
    const events = new EventSource(partyUrl('events'));
    events.onmessage = (e) => {
        try { applyRemote(JSON.parse(e.data)); } catch (err) { api.log('bad state', err); }
    };
    events.onerror = () => setStatus('連線斷了,重試中…');
    link = { ...link, events };
    updateWebPreference();
    pushToPage();
    timers.tick = setInterval(tick, TICK_MS);
    timers.resync = setInterval(() => syncClock(6), RESYNC_MS);
    ui.rerender?.();
}

// --- UI ------------------------------------------------------------------------

function buildUi(root) {
    root.innerHTML = '';
    const make = (tag, styles, text) => {
        const el = document.createElement(tag);
        if (styles) Object.assign(el.style, styles);
        if (text != null) el.textContent = text;
        return el;
    };
    const label = (text) => make('div', { fontSize: '11px', opacity: '0.55', margin: '10px 0 5px' }, text);
    const button = (text, active, onClick) => {
        const b = make('button', {
            flex: '1', padding: '6px 0', borderRadius: '6px', fontSize: '12px', cursor: 'pointer', border: 'none',
            background: active ? 'rgba(59,130,246,0.85)' : 'rgba(127,127,127,0.18)', color: active ? '#fff' : 'inherit'
        }, text);
        b.onclick = onClick;
        return b;
    };
    const slider = (min, max, step, value, onInput) => {
        const s = make('input', { width: '100%', accentColor: '#3b82f6' });
        Object.assign(s, { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value) });
        s.oninput = () => onInput(Number(s.value));
        return s;
    };

    root.appendChild(label('這台喇叭放'));
    const roles = make('div', { display: 'flex', gap: '4px' });
    for (const [id, name] of [['full', '完整'], ['bass', '低音'], ['vocal', '人聲']]) {
        roles.appendChild(button(name, prefs.role === id, () => {
            prefs = { ...prefs, role: id };
            save();
            if (!audio.slot && !page.handle) audio.slot = api.audio.ensureSlot();
            wireAudio();
            pushToPage();
            updateWebPreference();
            ui.rerender?.();
        }));
    }
    root.appendChild(roles);

    if (prefs.role !== 'full') {
        const freqLabel = label(`分頻點 ${prefs.freq} Hz`);
        root.appendChild(freqLabel);
        root.appendChild(slider(FREQ_MIN, FREQ_MAX, 5, prefs.freq, (v) => {
            setFreq(v);
            pushToPage();
            freqLabel.textContent = `分頻點 ${v} Hz`;
            save();
        }));
    }

    const volLabel = label(`這台音量 ${Math.round(prefs.volume * 100)}%`);
    root.appendChild(volLabel);
    const volSlider = slider(0, VOLUME_MAX * 100, 5, Math.round(prefs.volume * 100), (v) => {
        if (!audio.slot && !page.handle) audio.slot = api.audio.ensureSlot();
        setVolume(v / 100);
        volLabel.textContent = `這台音量 ${v}%`;
        pushToPage();
        save();
    });
    volSlider.ondblclick = () => { volSlider.value = '100'; volSlider.dispatchEvent(new Event('input')); };
    root.appendChild(volSlider);

    const manualLabel = label(`這台延後 ${prefs.manualMs} ms`);
    root.appendChild(manualLabel);
    const manual = slider(-MANUAL_MAX, MANUAL_MAX, 5, prefs.manualMs, (v) => {
        prefs = { ...prefs, manualMs: v };
        pushToPage();
        manualLabel.textContent = `這台延後 ${v} ms`;
        save();
    });
    manual.ondblclick = () => { manual.value = '0'; manual.dispatchEvent(new Event('input')); };
    root.appendChild(manual);

    root.appendChild(label('連線(兩台貼同一個網址)'));
    const input = make('input', {
        width: '100%', boxSizing: 'border-box', padding: '5px', borderRadius: '5px', fontSize: '11px',
        background: 'rgba(127,127,127,0.15)', color: 'inherit', border: '1px solid rgba(127,127,127,0.3)'
    });
    input.placeholder = 'http://192.168.x.x:31848/?k=…';
    input.value = prefs.url;
    root.appendChild(input);

    const row = make('div', { display: 'flex', gap: '4px', marginTop: '6px' });
    if (link.origin) {
        row.appendChild(button('中斷', false, () => {
            disconnect();
            prefs = { ...prefs, autoConnect: false };
            save();
            ui.rerender?.();
        }));
    } else {
        row.appendChild(button('連線', true, () => connect(input.value)));
        row.appendChild(button('用這台當主機', false, async () => {
            const url = await api.lan.getShareUrl();
            if (!url) { setStatus('先在 ReVid 開「區網分享」,再按一次'); return; }
            input.value = url;
            connect(url);
        }));
    }
    root.appendChild(row);

    ui.statusEl = make('div', { fontSize: '11px', opacity: '0.7', marginTop: '8px', lineHeight: '1.5' }, describe());
    root.appendChild(ui.statusEl);
}

module.exports = {
    activate(a) {
        api = a;
        const saved = api.storage?.get('prefs', null);
        if (saved) {
            prefs = {
                role: ['full', 'bass', 'vocal'].includes(saved.role) ? saved.role : 'full',
                freq: clamp(saved.freq, FREQ_MIN, FREQ_MAX, 120),
                volume: clamp(saved.volume, 0, VOLUME_MAX, 1),
                manualMs: clamp(saved.manualMs, -MANUAL_MAX, MANUAL_MAX, 0),
                url: typeof saved.url === 'string' ? saved.url : '',
                autoConnect: saved.autoConnect === true
            };
        }

        api.player.onPage(onPage);
        updateWebPreference();
        // Connected when ReVid last closed: pick it up again, so the second
        // machine needs nothing but opening ReVid.
        if (prefs.autoConnect && prefs.url) connect(prefs.url);

        api.audio.onSlot((slot) => {
            audio = { slot: slot || null, filters: [] };
            if (slot) wireAudio();
        });

        api.player.on('play', () => {
            // The player builds its audio graph lazily; a speaker set to bass
            // must not play full-range just because nothing asked for it yet.
            if (prefs.role !== 'full' && !audio.slot) api.audio.ensureSlot();
            onLocal('play');
        });
        api.player.on('pause', () => onLocal('pause'));
        api.player.on('seeked', () => onLocal('seek'));

        api.ui.registerPanel({
            title: '分頻同步',
            // In the main toolbar: the machine that follows may have nothing
            // open yet, and the panel has to be reachable from any mode.
            contexts: ['toolbar'],
            icon: 'SPL',
            mount(el) {
                // Rebuild on the next turn, never inside the click that asked
                // for it: a button removed mid-click no longer reaches the
                // panel's stopPropagation, and the click closes the panel.
                ui.rerender = () => setTimeout(() => { if (ui.rerender) buildUi(el); }, 0);
                buildUi(el);
            },
            unmount() {
                ui = { rerender: null, statusEl: null };
            }
        });
    },

    deactivate() {
        disconnect();
        page.offConsole?.();
        page = { handle: null, offConsole: null, status: null };
        unwire();
        audio = { slot: null, filters: [] };
        ui = { rerender: null, statusEl: null };
        api = null;
    },

    _internals: { expectedPosition, pickOffset, decideCorrection, parseShareUrl, AGENT_SRC, REPORT_PREFIX }
};
