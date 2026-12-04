import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ar } from './ar';
import { en, type Dict } from './en';

export type Lang = 'en' | 'ar';
export type TKey = keyof Dict;
const dicts: Record<Lang, Dict> = { en, ar };

interface I18n {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: TKey, vars?: Record<string, string | number>) => string;
  /** For keys built at run time (statuses, reasons); falls back to the raw value. */
  tk: (key: string, vars?: Record<string, string | number>) => string;
  list: (key: TKey) => string[];
  money: (egp: number, opts?: { sign?: boolean; compact?: boolean; decimals?: boolean }) => string;
  num: (n: number) => string;
  pct: (bps: number) => string;
  date: (iso: string, opts?: Intl.DateTimeFormatOptions) => string;
  dateTime: (iso: string) => string;
  dir: 'ltr' | 'rtl';
}

const Ctx = createContext<I18n | null>(null);
// Arabic text with Western digits, as amounts, IBANs and references are shown in the manual.
const locale = (l: Lang) => (l === 'ar' ? 'ar-EG-u-nu-latn' : 'en-GB');
const LRI = '⁦', PDI = '⁩';

export function I18nProvider({ children, onChange }: { children: ReactNode; onChange?: (l: Lang) => void }) {
  const [lang, setLangState] = useState<Lang>(() => {
    try { return (localStorage.getItem('tadfuq.lang') as Lang) || 'en'; } catch { return 'en'; }
  });
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem('tadfuq.lang', l); } catch { /* storage unavailable */ }
    onChange?.(l);
  }, [onChange]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
  }, [lang]);

  const value = useMemo<I18n>(() => {
    const d = dicts[lang];
    const fill = (s: string, vars?: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => (vars && k in vars ? String(vars[k]) : `{${k}}`));
    const nf = new Intl.NumberFormat(locale(lang), { maximumFractionDigits: 0 });
    const nf2 = new Intl.NumberFormat(locale(lang), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const cf = new Intl.NumberFormat(locale(lang), { notation: 'compact', maximumFractionDigits: 1 });
    return {
      lang, setLang, dir: lang === 'ar' ? 'rtl' : 'ltr',
      t: (key, vars) => fill(d[key] ?? String(key), vars),
      tk: (key, vars) => fill((d as Record<string, string>)[key] ?? key.split('_').slice(1).join(' '), vars),
      list: (key) => d[key].split('|'),
      num: (n) => nf.format(n),
      pct: (bps) => `${+(bps / 100).toFixed(2)}%`,
      money: (egp, opts) => {
        const abs = Math.abs(egp);
        const s = opts?.compact ? cf.format(abs) : opts?.decimals || abs % 1 !== 0 ? nf2.format(abs) : nf.format(abs);
        const sign = egp < 0 ? '−' : opts?.sign && egp > 0 ? '+' : '';
        return lang === 'ar' ? `${LRI}${sign}${s}${PDI} ${d.egp}` : `${sign}${d.egp} ${s}`;
      },
      date: (iso, opts) => new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso).toLocaleDateString(locale(lang), {
        day: 'numeric', month: 'short', year: 'numeric', timeZone: iso.length === 10 ? 'UTC' : 'Africa/Cairo', ...opts,
      }),
      dateTime: (iso) => new Date(iso).toLocaleString(locale(lang), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Cairo' }),
    };
  }, [lang, setLang]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useI18n outside provider');
  return v;
}

/** Keeps numbers, IBANs and references left-to-right inside Arabic text. */
export const ltr = (s: string) => `${LRI}${s}${PDI}`;
