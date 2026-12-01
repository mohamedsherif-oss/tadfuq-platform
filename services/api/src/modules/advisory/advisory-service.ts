import type { SmsProvider } from '../../adapters/sms.js';
import { ADVISORY_SERVICES, type AdvisoryRequest, type AdvisoryService as Svc } from '../../domain/platform.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { smsText } from '../../lib/sms-text.js';
import type { Store } from '../../repositories/store.js';

/** Legal Review, Support and Compliance unit: five services, per engagement or a monthly retainer. */
export const ADVISORY_CATALOGUE: { id: Svc; fromEgp?: number }[] = [
  { id: 'formation', fromEgp: 15_000 },
  { id: 'contracts', fromEgp: 5_000 },
  { id: 'legal_advice', fromEgp: 3_000 },
  { id: 'compliance_review', fromEgp: 20_000 },
  { id: 'data_protection' },                    // on request
];
export const ADVISORY_RETAINER_EGP = 25_000;   // a month, all five services

export class AdvisoryService {
  constructor(private readonly store: Store, private readonly sms: SmsProvider) {}

  async request(input: { smeId?: string; contact?: AdvisoryRequest['contact']; plan: AdvisoryRequest['plan']; services: Svc[]; message: string }, actor: string, notify?: { mobile: string; lang: 'en' | 'ar' }) {
    const services = input.plan === 'retainer' ? [...ADVISORY_SERVICES] : input.services;
    if (!services.length) throw unprocessable('Choose at least one service');
    if (!input.smeId && !input.contact?.name) throw unprocessable('Tell us your name and how to reach you');
    const r: AdvisoryRequest = {
      id: this.store.newId(), ref: this.store.nextRef('advisory'), smeId: input.smeId, contact: input.contact, plan: input.plan,
      services, message: input.message.slice(0, 2_000), status: 'received', createdAt: new Date().toISOString(),
    };
    this.store.advisory.put(r);
    this.store.audit.append({ actor, action: 'advisory.requested', entity: 'advisory_request', entityId: r.id, details: { ref: r.ref, plan: r.plan, services } });
    if (notify) await this.sms.send(notify.mobile, smsText('advisory', notify.lang, { ref: r.ref }));
    return r;
  }

  forSme(smeId: string) { return this.store.advisory.all().filter((r) => r.smeId === smeId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }

  cancel(smeId: string, id: string, actor: string) {
    const r = this.store.advisory.get(id);
    if (!r || r.smeId !== smeId) throw notFound('Request');
    if (!['received', 'proposal_ready'].includes(r.status)) throw conflict('Work has started: contact us to cancel');
    r.status = 'cancelled';
    this.store.advisory.put(r);
    this.store.audit.append({ actor, action: 'advisory.cancelled', entity: 'advisory_request', entityId: r.id, details: { ref: r.ref } });
    return r;
  }
}
