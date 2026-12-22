import test from 'node:test';
import assert from 'node:assert/strict';
import { translations, translate } from './translate.js';

test('both languages are there and say something', () => {
    assert.deepEqual(Object.keys(translations), ['en', 'zh-TW']);
    assert.equal(translate('en', 'openFolder'), 'Open Folder');
    assert.notEqual(translate('zh-TW', 'openFolder'), 'Open Folder');
    assert.notEqual(translate('zh-TW', 'openFolder'), 'openFolder');
});

test('every text exists in both languages', () => {
    const en = Object.keys(translations.en);
    const zh = new Set(Object.keys(translations['zh-TW']));
    assert.deepEqual(en.filter(k => !zh.has(k)), [], 'missing from zh-TW');
    assert.deepEqual([...zh].filter(k => !(k in translations.en)), [], 'missing from en');
});

test('a language that is not there falls back to English', () => {
    assert.equal(translate('fr', 'openFolder'), 'Open Folder');
    assert.equal(translate(undefined, 'openFolder'), 'Open Folder');
});

// Screens rely on this: `t('x')` never returns undefined.
test('a text nobody wrote comes back as its own name', () => {
    assert.equal(translate('en', 'noSuchTextAnywhere'), 'noSuchTextAnywhere');
    assert.equal(translate('zh-TW', 'noSuchTextAnywhere'), 'noSuchTextAnywhere');
});

test('an empty translation falls through to English, as it always has', () => {
    const tables = { en: { greeting: 'Hello', blank: '' }, 'zh-TW': { greeting: '' } };
    assert.equal(translate('zh-TW', 'greeting', tables), 'Hello');
    assert.equal(translate('en', 'blank', tables), 'blank');
});
