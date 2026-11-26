// Money helpers. All amounts are integer piastres (1 EGP = 100 piastres).

export const toPiastres = (egp: number): number => Math.round(egp * 100);
export const toEgp = (piastres: number): number => piastres / 100;

/** amount × basis points, rounded half-up to the nearest piastre. */
export const applyBps = (piastres: number, bps: number): number =>
  Math.round((piastres * bps) / 10_000);

/** Simple-interest discount: principal × annual rate × days / 365. */
export const discountFor = (principalPiastres: number, annualBps: number, days: number): number =>
  Math.round((principalPiastres * annualBps * days) / (10_000 * 365));
