// Egyptian business days: Sunday to Thursday, without public holidays.
// Islamic holidays follow the moon sighting; the dates below are the expected
// ones and Compliance can correct them in settings.
const HOLIDAYS = new Set([
  // 2026
  '2026-01-07', '2026-01-25', '2026-03-19', '2026-03-20', '2026-03-21', '2026-03-22', '2026-04-12', '2026-04-13', '2026-04-25',
  '2026-05-01', '2026-05-26', '2026-05-27', '2026-05-28', '2026-05-29', '2026-06-16', '2026-06-30', '2026-07-23', '2026-08-25', '2026-10-06',
  // 2027
  '2027-01-07', '2027-01-25', '2027-03-09', '2027-03-10', '2027-03-11', '2027-04-25', '2027-05-01', '2027-05-02', '2027-05-03',
  '2027-05-15', '2027-05-16', '2027-05-17', '2027-05-18', '2027-06-06', '2027-06-30', '2027-07-23', '2027-08-14', '2027-10-06',
]);

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function isBusinessDay(day: string): boolean {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();   // 5 = Friday, 6 = Saturday
  return dow !== 5 && dow !== 6 && !HOLIDAYS.has(day);
}

export function addBusinessDays(day: string, n: number): string {
  let d = new Date(`${day}T00:00:00Z`);
  let left = n;
  while (left > 0) {
    d = new Date(d.getTime() + 86_400_000);
    if (isBusinessDay(iso(d))) left--;
  }
  return iso(d);
}
