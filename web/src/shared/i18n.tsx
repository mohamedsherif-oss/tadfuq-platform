import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { en } from './locales/en';
import { ar } from './locales/ar';

export type Lang = 'en' | 'ar';
export type Key = keyof typeof en;
const DICTS: Record<Lang, Record<Key, string>> = { en, ar };
const STORAGE = 'tadfuq.lang';

interface I18n {
  lang: Lang;
  dir: 'ltr' | 'rtl';
  setLang: (l: Lang) => void;
  /** Translates a key; {name} placeholders are filled from vars. */
  t: (key: Key, vars?: Record<string, string | number>) => string;
  /** A status or code from the API (e.g. "disbursed") in the current language, or the code itself. */
  label: (code: string | undefined) => string;
  money: (egp: number | undefined, opts?: { currency?: boolean }) => string;
  moneyP: (piastres: number | undefined) => string;
  date: (iso: string | undefined) => string;
  num: (n: number | undefined, digits?: number) => string;
  pct: (bps: number | undefined) => string;
}

const Ctx = createContext<I18n | null>(null);

export function fill(text: string, vars?: Record<string, string | number>) {
  return vars ? text.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`)) : text;
}

export function makeI18n(lang: Lang, setLang: (l: Lang) => void = () => {}): I18n {
  const dict = DICTS[lang];
  const locale = lang === 'ar' ? 'ar-EG' : 'en-EG';
  const nf = (d = 2) => new Intl.NumberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d });
  return {
    lang, dir: lang === 'ar' ? 'rtl' : 'ltr', setLang,
    t: (key, vars) => fill(dict[key] ?? en[key] ?? key, vars),
    label: (code) => {
      if (!code) return '';
      const k = `status.${code}` as Key;
      return dict[k] ?? en[k] ?? code.replace(/_/g, ' ');
    },
    money: (egp, opts) => (egp === undefined || egp === null ? '—' : `${nf().format(egp)}${opts?.currency === false ? '' : ` ${dict['money.egp']}`}`),
    moneyP: (p) => (p === undefined || p === null ? '—' : `${nf().format(p / 100)} ${dict['money.egp']}`),
    date: (iso) => (iso ? new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG' : 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Africa/Cairo' }).format(new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso)) : '—'),
    num: (n, d = 0) => (n === undefined || n === null ? '—' : nf(d).format(n)),
    pct: (bps) => (bps === undefined || bps === null ? '—' : `${nf(1).format(bps / 100)}%`),
  };
}

export function I18nProvider({ children, initial }: { children: ReactNode; initial?: Lang }) {
  const [lang, setLangState] = useState<Lang>(() => initial ?? ((localStorage.getItem(STORAGE) as Lang) || (navigator.language?.startsWith('ar') ? 'ar' : 'en')));
  const setLang = useCallback((l: Lang) => { localStorage.setItem(STORAGE, l); setLangState(l); }, []);
  const value = useMemo(() => makeI18n(lang, setLang), [lang, setLang]);
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = value.dir;
  }, [lang, value.dir]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const v = useContext(Ctx);
  if (!v) throw new Error('useI18n outside I18nProvider');
  return v;
}

export function LanguageToggle() {
  const { lang, setLang, t } = useI18n();
  return (
    <button type="button" className="btn ghost lang" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')} aria-label={t('lang.switch')}>
      {lang === 'ar' ? 'English' : 'العربية'}
    </button>
  );
}
