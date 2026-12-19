const DAY_MS = 86_400_000;

/** ISO date (YYYY-MM-DD) of a Date, in UTC. */
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

export const addDays = (isoDay: string, days: number): string =>
  isoDate(new Date(Date.parse(`${isoDay}T00:00:00Z`) + days * DAY_MS));

/** Whole days from a to b (b - a). */
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / DAY_MS);

export const monthsBetween = (a: string, b: string): number => {
  const [ay, am] = a.split('-').map(Number);
  const [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
};

/** Adds Egyptian business days (the weekend is Friday and Saturday). Public holidays are not yet included. */
export function addBusinessDays(day: string, n: number): string {
  let d = day;
  let left = n;
  while (left > 0) {
    d = addDays(d, 1);
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (wd !== 5 && wd !== 6) left--;
  }
  return d;
}
