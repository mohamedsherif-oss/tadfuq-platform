// The public website: no account needed.

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ADVISORY_SERVICES, COMPLAINT_CATEGORIES } from '../domain/platform.js';
import { normalizeMobile } from '../modules/access/access-service.js';
import { ADVISORY_CATALOGUE, ADVISORY_RETAINER_EGP } from '../modules/advisory/advisory-service.js';
import { ComplaintService, FRA_CONTACT } from '../modules/complaints/complaint-service.js';
import type { Ctx } from './context.js';

const contact = z.object({ name: z.string().min(2).max(120), mobile: z.string().max(20).optional(), email: z.string().max(200).optional(), company: z.string().max(160).optional() });

export function registerPublicRoutes(app: FastifyInstance, c: Ctx) {
  const { deps } = c;
  const { advisory, complaints } = c.services;
  const p = deps.platform;

  /** Published pricing and rules, used by the website, the calculator and the FAQ. */
  app.get('/public/settings', async () => ({
    advanceRateBps: p.defaultAdvanceRateBps, monthlyFeeBps: p.defaultMonthlyFeeBps, termsDays: p.termsDays,
    minTurnover: p.minTurnover12mPiastres / 100, minMonths: p.minMonthsHistory, minInvoice: p.minInvoicePiastres / 100, maxDaysToDue: p.maxDaysToDue,
    advisory: { catalogue: ADVISORY_CATALOGUE, retainerEgp: ADVISORY_RETAINER_EGP }, fra: FRA_CONTACT, demo: Boolean(deps.demo),
  }));

  app.post('/public/contact', async (req, reply) => {
    const b = contact.extend({ message: z.string().min(5).max(3_000) }).parse(req.body);
    if (!b.email && !b.mobile) return reply.status(422).send({ error: 'contact', message: 'Leave an email or a mobile number' });
    const m = { id: deps.store.newId(), name: b.name, email: b.email, mobile: b.mobile && normalizeMobile(b.mobile), message: b.message, createdAt: new Date().toISOString() };
    deps.store.contactMessages.put(m);
    deps.store.audit.append({ actor: 'website', action: 'contact.received', entity: 'contact_message', entityId: m.id, details: {} });
    return reply.status(201).send({ ok: true });
  });

  app.post('/public/complaints', async (req, reply) => {
    const b = z.object({ contact, category: z.enum(COMPLAINT_CATEGORIES), subject: z.string().max(160), text: z.string().max(4_000) }).parse(req.body);
    if (!b.contact.email && !b.contact.mobile) return reply.status(422).send({ error: 'contact', message: 'Leave an email or a mobile number' });
    const mobile = b.contact.mobile ? normalizeMobile(b.contact.mobile) : undefined;
    const r = await complaints.create({ contact: { ...b.contact, mobile }, category: b.category, subject: b.subject, text: b.text }, 'website');
    const v = ComplaintService.view(r);
    return reply.status(201).send({ ref: v.ref, firstReplyDue: v.firstReplyDue, answerDue: v.answerDue, fra: v.fra });
  });

  app.post('/public/advisory', async (req, reply) => {
    const b = z.object({ contact, plan: z.enum(['per_engagement', 'retainer']), services: z.array(z.enum(ADVISORY_SERVICES)).default([]), message: z.string().max(2_000).default('') }).parse(req.body);
    const r = await advisory.request({ contact: b.contact, plan: b.plan, services: b.services, message: b.message }, 'website');
    return reply.status(201).send({ ref: r.ref });
  });
}
