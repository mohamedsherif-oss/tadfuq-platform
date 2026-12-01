import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../app.js';
import type { Sme, User } from '../domain/types.js';
import { AppError } from '../lib/errors.js';
import type { AccessService, ClientCtx } from '../modules/access/access-service.js';
import type { AdvisoryService } from '../modules/advisory/advisory-service.js';
import type { ApplicationService } from '../modules/applications/application-service.js';
import type { BankService } from '../modules/banking/bank-service.js';
import type { CashflowService } from '../modules/cashflow/cashflow-service.js';
import type { ComplaintService } from '../modules/complaints/complaint-service.js';
import type { FactoringService } from '../modules/factoring/factoring-service.js';
import type { AdvanceService } from '../modules/financing/advance-service.js';
import type { InvoiceService } from '../modules/invoices/invoice-service.js';
import type { EkycService } from '../modules/kyc/ekyc-service.js';
import type { SupplierPaymentService } from '../modules/payments/supplier-payment-service.js';
import type { SmeService } from '../modules/smes/sme-service.js';

export interface Services {
  smes: SmeService; invoices: InvoiceService; factoring: FactoringService; supplierPayments: SupplierPaymentService;
  cashflow: CashflowService; ekyc: EkycService; bank: BankService; access: AccessService; applications: ApplicationService;
  advances: AdvanceService; advisory: AdvisoryService; complaints: ComplaintService;
}

export interface Ctx {
  deps: Deps;
  services: Services;
  actorOf(req: FastifyRequest): string;
  session(req: FastifyRequest): { user: User; scope: 'setup' | 'full'; token: string } | undefined;
  /** A signed-in customer with a full session. */
  user(req: FastifyRequest): { user: User; token: string };
  /** A signed-in customer in the 30-minute set-up session (or a full one). */
  setupUser(req: FastifyRequest): { user: User; token: string; scope: 'setup' | 'full' };
  /** The signed-in customer's company. */
  company(req: FastifyRequest): { user: User; sme: Sme; token: string };
  client(req: FastifyRequest): ClientCtx;
}

export const bearer = (req: FastifyRequest) => req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
export const egp = z.number().positive().max(1_000_000_000);
export const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const IMAGE_BODY = { bodyLimit: 8_000_000 };
export const unauthenticated = () => new AppError(401, 'unauthenticated', 'Sign in again');
