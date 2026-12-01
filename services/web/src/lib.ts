// Small helpers shared by the portal pages.

export const todayIso = () => new Date().toISOString().slice(0, 10);
export const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

/** Valid Egyptian IBAN (mod-97) from a 25-digit body; used for "sample" buttons. */
export function makeIban(body25: string): string {
  const numeric = `${body25}141600`;            // E=14, G=16, then "00" for the check digits
  let r = 0;
  for (const ch of numeric) r = (r * 10 + Number(ch)) % 97;
  return `EG${String(98 - r).padStart(2, '0')}${body25}`;
}
export function isValidIban(raw: string) {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^EG\d{27}$/.test(iban)) return false;
  const re = iban.slice(4) + iban.slice(0, 4);
  let r = 0;
  for (const ch of re.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))) r = (r * 10 + Number(ch)) % 97;
  return r === 1;
}
export const formatIban = (iban: string) => iban.replace(/(.{4})/g, '$1 ').trim();
export const randomDigits = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

const GOV: Record<string, [string, string]> = {
  '01': ['Cairo', 'القاهرة'], '02': ['Alexandria', 'الإسكندرية'], '03': ['Port Said', 'بورسعيد'], '04': ['Suez', 'السويس'],
  '11': ['Damietta', 'دمياط'], '12': ['Dakahlia', 'الدقهلية'], '13': ['Sharqia', 'الشرقية'], '14': ['Qalyubia', 'القليوبية'],
  '15': ['Kafr El Sheikh', 'كفر الشيخ'], '16': ['Gharbia', 'الغربية'], '17': ['Monufia', 'المنوفية'], '18': ['Beheira', 'البحيرة'],
  '19': ['Ismailia', 'الإسماعيلية'], '21': ['Giza', 'الجيزة'], '22': ['Beni Suef', 'بني سويف'], '23': ['Fayoum', 'الفيوم'],
  '24': ['Minya', 'المنيا'], '25': ['Assiut', 'أسيوط'], '26': ['Sohag', 'سوهاج'], '27': ['Qena', 'قنا'], '28': ['Aswan', 'أسوان'],
  '29': ['Luxor', 'الأقصر'], '31': ['Red Sea', 'البحر الأحمر'], '32': ['New Valley', 'الوادي الجديد'], '33': ['Matrouh', 'مطروح'],
  '34': ['North Sinai', 'شمال سيناء'], '35': ['South Sinai', 'جنوب سيناء'], '88': ['Born abroad', 'خارج الجمهورية'],
};

/** Reads an Egyptian national ID (C YYMMDD GG SSSS K). Same rules as the API. */
export function parseNid(raw: string, lang: 'en' | 'ar') {
  const id = raw.replace(/\s+/g, '');
  if (!/^[23]\d{13}$/.test(id)) return undefined;
  const y = (id[0] === '2' ? 1900 : 2000) + Number(id.slice(1, 3));
  const m = Number(id.slice(3, 5)), d = Number(id.slice(5, 7));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  const gov = GOV[id.slice(7, 9)];
  if (!gov) return undefined;
  return { dob: dt.toISOString().slice(0, 10), gov: gov[lang === 'ar' ? 1 : 0], male: Number(id[12]) % 2 === 1 };
}
