import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Pilot mode: some outside services (SMS, bank transfers, ETA, eKYC, I-Score) are simulated.
 * What a simulated service would have delivered to the person (an SMS code, a test-transfer amount)
 * is collected per request and, when SHOW_SIMULATED is on, returned to that request's caller in the
 * `x-tadfuq-simulated` header so the web app can show it. Never on in production.
 */
export interface SimulatedNotice { kind: 'sms'; to: string; text: string }

const current = new AsyncLocalStorage<SimulatedNotice[]>();

/** Runs the rest of the request (`next`) with a fresh list of notices. */
export function withSimulationScope(next: () => void) { current.run([], next); }
export function recordSimulated(n: SimulatedNotice) { current.getStore()?.push(n); }
export function simulatedNotices(): SimulatedNotice[] { return current.getStore() ?? []; }
export function encodeNotices(list: SimulatedNotice[]) { return Buffer.from(JSON.stringify(list), 'utf8').toString('base64url'); }
