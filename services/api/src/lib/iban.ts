// Egyptian IBANs: "EG" + 2 check digits + 25 digits = 29 characters.
// Validated with the ISO 13616 mod-97 checksum.

export function normalizeIban(iban: string): string {
  return iban.replace(/\s+/g, '').toUpperCase();
}

export function isValidEgyptianIban(raw: string): boolean {
  const iban = normalizeIban(raw);
  if (!/^EG\d{27}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let remainder = 0;
  for (const ch of numeric) remainder = (remainder * 10 + Number(ch)) % 97;
  return remainder === 1;
}

/** Builds a valid Egyptian IBAN from its 25-digit body (used for tests and fixtures). */
export function makeEgyptianIban(body25: string): string {
  if (!/^\d{25}$/.test(body25)) throw new Error('IBAN body must be 25 digits');
  const numeric = `${body25}${'E'.charCodeAt(0) - 55}${'G'.charCodeAt(0) - 55}00`;
  let remainder = 0;
  for (const ch of numeric) remainder = (remainder * 10 + Number(ch)) % 97;
  const check = String(98 - remainder).padStart(2, '0');
  return `EG${check}${body25}`;
}

/** For screens and messages: never show or log a full IBAN. */
export const maskIban = (iban: string) => (iban.length > 8 ? `${iban.slice(0, 4)} •••• ${iban.slice(-4)}` : '••••');
