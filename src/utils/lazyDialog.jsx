import { Component, lazy, Suspense } from 'react';

// If the dialog's file cannot be fetched, React throws while rendering. With
// nothing to catch it the whole app would unmount, so the failure stays here:
// the dialog does not appear and is closed again, the rest keeps running.
class DialogLoadBoundary extends Component {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch() {
        this.props.onFailed?.();
    }

    render() {
        return this.state.failed ? null : this.props.children;
    }
}

// A dialog whose code is fetched the first time it is opened. It carries its
// own Suspense boundary: without one, the wait would bubble up and blank the
// whole app (and the playing video) for the moment the file loads.
export function lazyDialog(load, exportName) {
    const Loaded = lazy(() => load().then((module) => ({ default: module[exportName] })));
    return function LazyDialog(props) {
        return (
            <DialogLoadBoundary onFailed={props.onClose}>
                <Suspense fallback={null}>
                    <Loaded {...props} />
                </Suspense>
            </DialogLoadBoundary>
        );
    };
}
