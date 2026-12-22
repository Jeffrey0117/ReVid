// These scripts run inside a course page, where no test can follow them. What
// can be checked here: each one is valid JavaScript, the video search finds
// what it should in a stand-in page, and a replayed click cannot break out of
// the text it is written into.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {
    DEFINE_FOCUS_FUNCTIONS, CLICK_TRACKING_SCRIPT, CHECK_VIDEO_SCRIPT,
    CAPTURE_THUMBNAIL_SCRIPT, FIND_VIDEO_SCRIPT, replayClickScript
} from './webviewScripts.js';

// A node of a stand-in page: its <video>s, its children, and maybe a shadow root.
const node = ({ videos = [], children = [], shadowRoot = null } = {}) => {
    const all = [];
    const collect = (n) => { for (const c of n.children) { all.push(c); collect(c); } };
    const self = { videos, children, shadowRoot };
    self.querySelectorAll = (selector) => {
        all.length = 0;
        collect(self);
        if (selector === 'video') return [...videos, ...all.flatMap(c => c.videos)];
        return all;
    };
    return self;
};
const findIn = (document) => vm.runInNewContext(`${FIND_VIDEO_SCRIPT}; findVideo();`, { document });

test('every injected script is valid JavaScript', () => {
    const scripts = {
        DEFINE_FOCUS_FUNCTIONS, CLICK_TRACKING_SCRIPT, CHECK_VIDEO_SCRIPT, CAPTURE_THUMBNAIL_SCRIPT,
        FIND_VIDEO_SCRIPT, replay: replayClickScript({ selector: 'a', text: 'Play', parentSelector: 'nav' })
    };
    for (const [name, text] of Object.entries(scripts)) {
        assert.ok(text.trim().length > 50, `${name} is there`);
        assert.doesNotThrow(() => new vm.Script(text), `${name} parses`);
    }
});

test('the video search finds a video on the page itself', () => {
    const video = { id: 'plain' };
    assert.equal(findIn(node({ videos: [video] })), video);
});

test('it looks inside shadow roots, however deep', () => {
    const video = { id: 'deep' };
    const inner = node({ shadowRoot: node({ videos: [video] }) });
    const outer = node({ shadowRoot: node({ children: [inner] }) });
    assert.equal(findIn(node({ children: [node(), outer] })), video);
});

test('a video on the page wins over one in a shadow root', () => {
    const onPage = { id: 'page' };
    const hidden = node({ shadowRoot: node({ videos: [{ id: 'shadow' }] }) });
    assert.equal(findIn(node({ videos: [onPage], children: [hidden] })), onPage);
});

test('no video, or a root that cannot be read, gives null', () => {
    assert.equal(findIn(node({ children: [node(), node()] })), null);
    const closed = node();
    closed.querySelectorAll = () => { throw new Error('closed'); };
    assert.equal(findIn(node({ children: [node({ shadowRoot: closed })] })), null);
});

test('a replayed click is written in as data, whatever the page called its elements', () => {
    const clicked = [];
    const target = { textContent: ' Lesson 2 ', click: () => clicked.push('target') };
    const selector = 'a[title="it\'s `odd` ${x}"]';
    const document = {
        querySelectorAll: (asked) => (asked === selector ? [target] : []),
        querySelector: () => null
    };
    const result = vm.runInNewContext(replayClickScript({ selector, text: 'Lesson 2', parentSelector: null }), { document });
    assert.equal(result, true);
    assert.deepEqual(clicked, ['target']);
});

test('a replayed click that finds nothing says so', () => {
    const document = { querySelectorAll: () => [], querySelector: () => null };
    assert.equal(vm.runInNewContext(replayClickScript({ selector: '.gone', text: '', parentSelector: '' }), { document }), false);
});
