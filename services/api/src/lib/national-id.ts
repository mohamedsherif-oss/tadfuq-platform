/**
 * Egyptian national ID (14 digits): C YYMMDD GG SSSS K
 *  C = century (2 = 1900s, 3 = 2000s), YYMMDD = date of birth,
 *  GG = governorate of birth, SSSS = serial (9th digit odd = male), K = check digit.
 * The check-digit algorithm is not published, so we validate structure and the
 * date only; the eKYC provider confirms the number against Civil Status records.
 */
const GOVERNORATES = new Set(['01', '02', '03', '04', '11', '12', '13', '14', '15', '16', '17', '18', '19', '21', '22', '23', '24', '25',
  '26', '27', '28', '29', '31', '32', '33', '34', '35', '88']);

export interface NationalIdInfo { dateOfBirth: string; governorate: string; sex: 'male' | 'female' }

export function parseNationalId(id: string, today = new Date()): NationalIdInfo | undefined {
  if (!/^[23]\d{13}$/.test(id)) return undefined;
  const century = id[0] === '2' ? 1900 : 2000;
  const y = century + Number(id.slice(1, 3));
  const m = Number(id.slice(3, 5));
  const d = Number(id.slice(5, 7));
  const dob = new Date(Date.UTC(y, m - 1, d));
  if (dob.getUTCFullYear() !== y || dob.getUTCMonth() !== m - 1 || dob.getUTCDate() !== d) return undefined;
  if (dob > today) return undefined;
  const governorate = id.slice(7, 9);
  if (!GOVERNORATES.has(governorate)) return undefined;
  return { dateOfBirth: dob.toISOString().slice(0, 10), governorate, sex: Number(id[12]) % 2 === 1 ? 'male' : 'female' };
}

/** Age in whole years on a date. */
export function ageOn(dateOfBirth: string, onDay: string): number {
  const [by, bm, bd] = dateOfBirth.split('-').map(Number);
  const [y, m, d] = onDay.split('-').map(Number);
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
}
