// A .revid file comes from someone else and opens on a double-click, so what
// it may put into the app is narrow: web addresses for courses, harmless
// sources for thumbnails.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    validateRevidFile, revidToCourse, revidListToCourses, isSafeCourseUrl, safeThumbnail
} from './revidFile.js';

const video = (over = {}) => ({ v: 1, type: 'virtual-video', url: 'https://example.com/course/1', ...over });

const BAD_URLS = [
    'file://attacker-host/share/x.html',
    'file:///C:/Users/me/page.html',
    '\\\\attacker-host\\share\\x.html',
    'javascript:alert(1)',
    'data:text/html,<script>1</script>',
    'local-video:///C:/x.mp4',
    'smb://attacker-host/share',
    'example.com/no-scheme'
];

test('a course file with a web address is accepted', () => {
    assert.deepEqual(validateRevidFile(video()), { valid: true });
    assert.equal(validateRevidFile(video({ url: 'http://example.com/a' })).valid, true);
});

test('a course file pointing anywhere but the web is refused', () => {
    for (const url of BAD_URLS) {
        assert.equal(validateRevidFile(video({ url })).valid, false, url);
        assert.equal(isSafeCourseUrl(url), false, url);
    }
});

test('a backup keeps its good courses and leaves out the ones pointing off the web', () => {
    const courses = revidListToCourses([
        video({ title: 'kept' }),
        video({ url: 'file://attacker-host/share/x.html', title: 'dropped' }),
        video({ url: 'https://example.com/2', title: 'also kept' }),
        null,
        'text',
        { type: 'revid-collection', folders: [] }
    ]);
    assert.deepEqual(courses.map(c => c.title), ['kept', 'also kept']);
    assert.deepEqual(revidListToCourses(undefined), []);
    assert.deepEqual(revidListToCourses({ length: 1 }), []);
});

test('an imported thumbnail cannot be a network path or an odd scheme', () => {
    for (const bad of [
        '\\\\attacker-host\\share\\t.jpg',
        '//attacker-host/share/t.jpg',
        'file://attacker-host/share/t.jpg',
        'javascript:alert(1)',
        'data:text/html,<b>x</b>',
        'smb://attacker-host/t.jpg',
        // A browser drops tabs and line breaks from an address before reading it.
        'fi\tle://attacker-host/share/t.jpg',
        'file\n://attacker-host/share/t.jpg',
        '\t\\\\attacker-host\\share\\t.jpg',
        '/\t/attacker-host/share/t.jpg',
        { not: 'a string' }
    ]) {
        assert.equal(safeThumbnail(bad), null, String(bad));
        assert.equal(revidToCourse(video({ thumbnail: bad })).thumbnail, null, String(bad));
    }
});

test('an ordinary thumbnail is kept', () => {
    for (const good of [
        'https://img.example.com/t.jpg',
        'http://img.example.com/t.jpg',
        'data:image/png;base64,AAAA',
        'C:\\Users\\me\\AppData\\Roaming\\revid\\thumbnails\\abc.jpg',
        '/Users/me/Library/Application Support/revid/thumbnails/abc.jpg'
    ]) {
        assert.equal(safeThumbnail(good), good, good);
    }
    assert.equal(safeThumbnail(null), null);
    assert.equal(safeThumbnail(''), null);
});
