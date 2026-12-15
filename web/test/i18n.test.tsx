import { act, render, screen } from '@testing-library/react';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { I18nProvider, LanguageToggle, makeI18n, useI18n } from '../src/shared/i18n';
import { ar } from '../src/shared/locales/ar';
import { en } from '../src/shared/locales/en';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
});
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('has the same keys and placeholders in English and Arabic, and Arabic text in Arabic', () => {
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
    for (const k of Object.keys(en) as (keyof typeof en)[]) {
      expect(en[k].trim(), k).not.toBe('');
      expect(placeholders(ar[k]), k).toEqual(placeholders(en[k]));
      expect(/[؀-ۿ]/.test(ar[k]), `${k} should be in Arabic`).toBe(true);
    }
  });

  it('defines every key the screens use', () => {
    const used = new Set<string>();
    for (const f of files(join(__dirname, '..', 'src'))) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) used.add(m[1]);
      for (const m of src.matchAll(/(?:label|area|titleKey): '([a-z]+\.[a-zA-Z0-9_.]+)'/g)) used.add(m[1]);
    }
    const missing = [...used].filter((k) => !(k in en));
    expect(missing).toEqual([]);
    expect(used.size).toBeGreaterThan(300);
  });
});

describe('language and direction', () => {
  it('sets the page to right-to-left Arabic and back', async () => {
    function Probe() { const { t } = useI18n(); return <p>{t('nav.invoices')}</p>; }
    render(<I18nProvider initial="ar"><Probe /><LanguageToggle /></I18nProvider>);
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ar');
    expect(screen.getByText('الفواتير')).toBeInTheDocument();
    await act(async () => { screen.getByRole('button', { name: 'تغيير اللغة' }).click(); });
    expect(document.documentElement.dir).toBe('ltr');
    expect(screen.getByText('Invoices')).toBeInTheDocument();
    expect(localStorage.getItem('tadfuq.lang')).toBe('en');
  });

  it('formats money, dates and statuses for each language', () => {
    const e = makeI18n('en'); const a = makeI18n('ar');
    expect(e.money(430000)).toBe('430,000.00 EGP');
    expect(e.moneyP(38_700_050)).toBe('387,000.50 EGP');
    expect(a.money(430000)).toBe('٤٣٠٬٠٠٠٫٠٠ ج.م');
    expect(e.date('2026-12-15')).toBe('15 Dec 2026');
    expect(a.label('disbursed')).toBe('تم الصرف');
    expect(e.label('route_notified')).toContain('Notified');
    expect(e.label('something_new')).toBe('something new');
    expect(e.pct(9000)).toBe('90.0%');
  });
});
