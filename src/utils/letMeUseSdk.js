// The LetMeUse login script is loaded `async` (index.html) so the app never
// waits for the network to draw itself. That means it can arrive at any time:
// before React mounts, a moment later, or long after on a slow connection.
//
// Polls for a short while (the script sets `ready` a little after it runs),
// gives up so the UI can settle as "guest", and starts again if the script's
// `load` event shows it arrived after all.
export function whenSdkReady({
    getSdk,
    script,
    onReady,
    onGiveUp,
    pollMs = 100,
    maxAttempts = 50,
    setTimer = setTimeout,
    clearTimer = clearTimeout
}) {
    let done = false;
    let attempts = 0;
    let timer = null;

    const poll = () => {
        if (done) return;
        const sdk = getSdk();
        if (sdk && sdk.ready) {
            done = true;
            onReady(sdk);
            return;
        }
        attempts++;
        if (attempts < maxAttempts) timer = setTimer(poll, pollMs);
        else onGiveUp?.();
    };

    const onLoad = () => {
        if (done) return;
        clearTimer(timer);
        attempts = 0;
        poll();
    };

    script?.addEventListener('load', onLoad);
    poll();

    return () => {
        done = true;
        clearTimer(timer);
        script?.removeEventListener('load', onLoad);
    };
}
