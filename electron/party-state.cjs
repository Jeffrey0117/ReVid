// Shared playback for "split" listening: several ReVid windows (on one or
// many computers) play the same video in step, each through its own speaker.
//
// The state is a promise about time, not a stream of positions: "from server
// time `at`, the video is at `position` and running". Every machine works out
// where it should be from that, so one late message cannot drift anyone.

// How far ahead a start is scheduled. Every machine must have heard about it
// before it happens, or that machine starts late and has to jump.
const LEAD_MS = 800;
const MAX_POSITION = 1e6;   // ~11 days of video: anything above is garbage
const MAX_VIDEO_NAME = 300;
const ACTIONS = new Set(['play', 'pause', 'seek']);

function expectedPosition(state, serverNow) {
    if (!state.playing || serverNow <= state.at) return state.position;
    return state.position + (serverNow - state.at) / 1000;
}

function validate(cmd) {
    if (!cmd || typeof cmd !== 'object') return 'command must be an object';
    if (!ACTIONS.has(cmd.action)) return 'unknown action';
    const p = cmd.position;
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > MAX_POSITION) {
        return 'position must be a number of seconds';
    }
    if (cmd.video != null && (typeof cmd.video !== 'string' || cmd.video.length > MAX_VIDEO_NAME)) {
        return 'video must be a short name';
    }
    return null;
}

function createParty({ now = Date.now } = {}) {
    let state = { seq: 0, playing: false, position: 0, at: now(), video: '' };

    function apply(cmd) {
        const error = validate(cmd);
        if (error) return { ok: false, error };

        const t = now();
        const playing = cmd.action === 'play' || (cmd.action === 'seek' && state.playing);
        state = {
            seq: state.seq + 1,
            playing,
            position: cmd.position,
            at: playing ? t + LEAD_MS : t,
            video: typeof cmd.video === 'string' && cmd.video ? cmd.video : state.video
        };
        return { ok: true, state: { ...state } };
    }

    return { apply, snapshot: () => ({ ...state }) };
}

module.exports = { createParty, expectedPosition, LEAD_MS };
