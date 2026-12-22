import en from './en.js';
import zhTW from './zh-TW.js';

export const translations = { en, 'zh-TW': zhTW };

// The text for a key: in the chosen language, else in English, else the key
// itself, so a screen never shows nothing. `||` on purpose: an empty text
// counts as missing.
export const translate = (lang, key, tables = translations) =>
  tables[lang]?.[key] || tables.en[key] || key;
