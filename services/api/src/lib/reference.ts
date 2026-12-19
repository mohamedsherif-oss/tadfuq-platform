/** Repayment reference for an advance: TQ- and the first 8 hex digits of its id (same rule as migration 005). */
export const requestReference = (id: string) => `TQ-${id.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
/** Finds TQ- references in a bank narrative, however the payer typed them. */
export const findReferences = (text: string) =>
  [...new Set([...text.toUpperCase().matchAll(/T\s*Q\s*[-_ ]?\s*([0-9A-F]{8})\b/g)].map((m) => `TQ-${m[1]}`))];
