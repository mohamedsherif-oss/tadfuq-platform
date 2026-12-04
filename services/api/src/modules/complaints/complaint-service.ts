import type { SmsProvider } from '../../adapters/sms.js';
import type { Complaint, ComplaintCategory } from '../../domain/platform.js';
import { addBusinessDays } from '../../lib/business-days.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { smsText } from '../../lib/sms-text.js';
import type { Store } from '../../repositories/store.js';

/**
 * Complaints from the portal or the website (no account needed). First reply
 * within 2 business days, an answer within 15; every page shows how to take the
 * complaint to the FRA.
 */
export const FRA_CONTACT = {
  name: 'Financial Regulatory Authority (FRA), complaints department',
  website: 'https://fra.gov.eg',
  note: 'Phone and address to be confirmed by Compliance before launch',
};

export class ComplaintService {
  constructor(private readonly store: Store, private readonly sms: SmsProvider, private readonly today: () => string) {}

  async create(input: { smeId?: string; userId?: string; contact?: Complaint['contact']; category: ComplaintCategory; subject: string; text: string; advanceRef?: string },
    actor: string, notify?: { mobile: string; lang: 'en' | 'ar' }) {
    if (input.subject.trim().length < 3 || input.text.trim().length < 10) throw unprocessable('Add a subject and tell us what happened');
    if (!input.smeId && !input.contact?.name) throw unprocessable('Tell us your name and how to reach you');
    const today = this.today();
    const c: Complaint = {
      id: this.store.newId(), ref: this.store.nextRef('complaint'), smeId: input.smeId, userId: input.userId, contact: input.contact,
      category: input.category, subject: input.subject.trim().slice(0, 160), advanceRef: input.advanceRef, status: 'received',
      firstReplyDue: addBusinessDays(today, 2), answerDue: addBusinessDays(today, 15),
      messages: [{ at: new Date().toISOString(), from: 'customer', text: input.text.trim().slice(0, 4_000) }], createdAt: new Date().toISOString(),
    };
    this.store.complaints.put(c);
    this.store.audit.append({ actor, action: 'complaint.received', entity: 'complaint', entityId: c.id, details: { ref: c.ref, category: c.category } });
    const to = notify ?? (input.contact?.mobile ? { mobile: input.contact.mobile, lang: 'en' as const } : undefined);
    if (to) await this.sms.send(to.mobile, smsText('complaint', to.lang, { ref: c.ref, first: c.firstReplyDue, answer: c.answerDue }));
    return c;
  }

  forSme(smeId: string) { return this.store.complaints.all().filter((c) => c.smeId === smeId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }

  addMessage(smeId: string, id: string, text: string, actor: string) {
    const c = this.store.complaints.get(id);
    if (!c || c.smeId !== smeId) throw notFound('Complaint');
    if (c.status === 'resolved') throw conflict('This complaint is resolved: open a new one');
    if (text.trim().length < 2) throw unprocessable('Write a message');
    c.messages.push({ at: new Date().toISOString(), from: 'customer', text: text.trim().slice(0, 4_000) });
    this.store.complaints.put(c);
    this.store.audit.append({ actor, action: 'complaint.customer_message', entity: 'complaint', entityId: c.id, details: { ref: c.ref } });
    return c;
  }

  static view(c: Complaint) { return { ...c, messages: c.messages.filter((m) => !m.internal), fra: FRA_CONTACT }; }
}
