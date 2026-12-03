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

// --- state -------------------------------------------------------------------

let api = null;
let prefs = { role: 'full', freq: 120, manualMs: 0, url: '' };
let audio = { slot: null, filters: [] };
let link = { events: null, origin: '', token: '', offset: 0, remote: null, status: '未連線' };
let timers = { tick: null, resync: null, start: null };
let suppressUntil = 0;
let seekLead = 0.08;           // seeking stalls playback a little; learned as we go
let skipTicks = 0;
let justSeeked = false;     // the next measurement tells us what that seek really cost
let lastDiffMs = null;
let ui = { rerender: null, statusEl: null };

const now = () => performance.timeOrigin + performance.now();
const save = () => api?.storage?.set('prefs', prefs);

// --- audio: one speaker gets the lows, the other the rest --------------------

function unwire() {
    const route = audio.slot?.route;
    for (const f of audio.filters) { try { f.disconnect(); } catch (e) { /* gone */ } }
    audio.filters = [];
    if (route) {
        try { route.input.disconnect(); } catch (e) { /* not connected */ }
        try { route.input.connect(route.output); } catch (e) { /* gone */ }
    }
}

function wireAudio() {
    const route = audio.slot?.route;
    if (!route) return;
    unwire();
    if (prefs.role === 'full') return;
    const ctx = audio.slot.context;
    const type = prefs.role === 'bass' ? 'lowpass' : 'highpass';
    // Two 12 dB/oct stages at Q 0.707: close to a 24 dB/oct Linkwitz-Riley,
    // so the two speakers add back up flat around the crossover.
    const make = () => new BiquadFilterNode(ctx, { type, frequency: prefs.freq, Q: 0.707 });
    audio.filters = [make(), make()];
    try {
        route.input.disconnect();
        route.input.connect(audio.filters[0]).connect(audio.filters[1]).connect(route.output);
    } catch (e) {
        api.log('could not wire the filters', e);
        unwire();
    }
}

function setFreq(freq) {
    prefs = { ...prefs, freq };
    for (const f of audio.filters) f.frequency.setTargetAtTime(freq, f.context.currentTime, 0.02);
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
}

async function sendCommand(action) {
    if (!link.origin) return;
    const body = JSON.stringify({
        action,
        position: Math.max(0, api.player.getCurrentTime()),
        video: api.player.getSourceName()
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
    const mine = api.player.getSourceName();
    if (r.video && mine && r.video !== mine) return `片子不同:對方在播「${r.video}」`;
    if (!r.playing) return '已連線 · 暫停中';
    return lastDiffMs === null ? '已連線 · 播放中' : `已連線 · 誤差 ${lastDiffMs} ms`;
}

// --- following the shared state ----------------------------------------------

function quietly(fn) {
    suppressUntil = performance.now() + SUPPRESS_MS;
    fn();
}

function applyRemote(state) {
    link = { ...link, remote: state };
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
    if (performance.now() < suppressUntil || !link.origin) return;
    sendCommand(action);
}

function disconnect() {
    link.events?.close();
    clearInterval(timers.tick);
    clearInterval(timers.resync);
    clearTimeout(timers.start);
    timers = { tick: null, resync: null, start: null };
    link = { events: null, origin: '', token: '', offset: 0, remote: null, status: '未連線' };
    api?.player.setRate(1);
    lastDiffMs = null;
}

async function connect(url) {
    const parsed = parseShareUrl(url);
    if (!parsed) { setStatus('網址不對,要貼區網分享的完整網址'); return; }
    disconnect();
    link = { ...link, ...parsed, status: '連線中…' };
    prefs = { ...prefs, url };
    save();
    setStatus('對時中…');
    await syncClock();
    const events = new EventSource(partyUrl('events'));
    events.onmessage = (e) => {
        try { applyRemote(JSON.parse(e.data)); } catch (err) { api.log('bad state', err); }
    };
    events.onerror = () => setStatus('連線斷了,重試中…');
    link = { ...link, events };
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
            if (!audio.slot) audio.slot = api.audio.ensureSlot();
            wireAudio();
            ui.rerender?.();
        }));
    }
    root.appendChild(roles);

    if (prefs.role !== 'full') {
        const freqLabel = label(`分頻點 ${prefs.freq} Hz`);
        root.appendChild(freqLabel);
        root.appendChild(slider(FREQ_MIN, FREQ_MAX, 5, prefs.freq, (v) => {
            setFreq(v);
            freqLabel.textContent = `分頻點 ${v} Hz`;
            save();
        }));
    }

    const manualLabel = label(`這台延後 ${prefs.manualMs} ms`);
    root.appendChild(manualLabel);
    const manual = slider(-MANUAL_MAX, MANUAL_MAX, 5, prefs.manualMs, (v) => {
        prefs = { ...prefs, manualMs: v };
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
        row.appendChild(button('中斷', false, () => { disconnect(); ui.rerender?.(); }));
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
                manualMs: clamp(saved.manualMs, -MANUAL_MAX, MANUAL_MAX, 0),
                url: typeof saved.url === 'string' ? saved.url : ''
            };
        }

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
        unwire();
        audio = { slot: null, filters: [] };
        ui = { rerender: null, statusEl: null };
        api = null;
    },

    _internals: { expectedPosition, pickOffset, decideCorrection, parseShareUrl }
};
