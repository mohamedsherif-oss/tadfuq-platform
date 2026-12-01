// Egyptian national ID numbers: 14 digits.
//   C YYMMDD GG SSSS K
//   C    century of birth (2 = 1900s, 3 = 2000s)
//   YYMMDD date of birth
//   GG   governorate of birth registration (88 = born abroad)
//   SSSS sequence; the last of these digits is odd for men, even for women
//   K    check digit (algorithm not published, so it is not validated here)

const GOVERNORATES: Record<string, string> = {
  '01': 'Cairo', '02': 'Alexandria', '03': 'Port Said', '04': 'Suez', '11': 'Damietta', '12': 'Dakahlia',
  '13': 'Sharqia', '14': 'Qalyubia', '15': 'Kafr El Sheikh', '16': 'Gharbia', '17': 'Monufia', '18': 'Beheira',
  '19': 'Ismailia', '21': 'Giza', '22': 'Beni Suef', '23': 'Fayoum', '24': 'Minya', '25': 'Assiut',
  '26': 'Sohag', '27': 'Qena', '28': 'Aswan', '29': 'Luxor', '31': 'Red Sea', '32': 'New Valley',
  '33': 'Matrouh', '34': 'North Sinai', '35': 'South Sinai', '88': 'Born abroad',
};

export interface NationalIdInfo { dateOfBirth: string; gender: 'male' | 'female'; governorate: string }

export function parseNationalId(raw: string): NationalIdInfo | undefined {
  const id = raw.replace(/\s+/g, '');
  if (!/^[23]\d{13}$/.test(id)) return undefined;
  const century = id[0] === '2' ? 1900 : 2000;
  const year = century + Number(id.slice(1, 3));
  const month = Number(id.slice(3, 5));
  const day = Number(id.slice(5, 7));
  const dob = new Date(Date.UTC(year, month - 1, day));
  if (dob.getUTCFullYear() !== year || dob.getUTCMonth() !== month - 1 || dob.getUTCDate() !== day) return undefined;
  const governorate = GOVERNORATES[id.slice(7, 9)];
  if (!governorate) return undefined;
  return {
    dateOfBirth: dob.toISOString().slice(0, 10),
    gender: Number(id[12]) % 2 === 1 ? 'male' : 'female',
    governorate,
  };
}

export const maskNationalId = (id: string) => `**********${id.slice(-4)}`;
