import { useState, useCallback, useMemo, createContext, useContext } from 'react';
import { translate } from './i18n/translate.js';

const LANG_KEY = 'revid-lang';

const I18nContext = createContext(null);

export const useI18n = () => {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    // Fallback if outside provider
    return { t: (key) => translate('en', key), lang: 'en', setLang: () => {} };
  }
  return ctx;
};

export const I18nProvider = ({ children }) => {
  const [lang, setLangState] = useState(() =>
    localStorage.getItem(LANG_KEY) || 'en'
  );

  const setLang = useCallback((newLang) => {
    setLangState(newLang);
    localStorage.setItem(LANG_KEY, newLang);
  }, []);

  const t = useCallback(
    (key) => translate(lang, key),
    [lang]
  );

  const value = useMemo(() => ({ t, lang, setLang }), [t, lang, setLang]);

  return (
    <I18nContext.Provider value={value}>
      {children}
    </I18nContext.Provider>
  );
};
