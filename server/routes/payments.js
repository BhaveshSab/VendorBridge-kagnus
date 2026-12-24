import { Router } from "express";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { ApiError, currentVendorFor, parse, requireAuth, requireRole } from "../auth.js";
import { invalidateCache } from "../cache.js";
import { prisma } from "../db.js";
import {
  paymentOut,
  recordBankPayment,
  recordBankRefund,
  refundOut,
  settlementOut,
} from "../ledger.js";

const PAY_ROLES = ["admin", "procurement"];
const STAFF_ROLES = ["admin", "procurement", "manager"];
const moneySchema = z.union([z.string(), z.number()]);
const paymentSchema = z.object({
  amount: moneySchema,
  reference: z.string().trim().max(120).optional().default(""),
  idempotencyKey: z.string().trim().max(255).optional().default(""),
});
const refundSchema = z.object({
  amount: moneySchema,
  reason: z.string().trim().max(240).optional().default(""),
  idempotencyKey: z.string().trim().max(255).optional().default(""),
});

function numericId(raw, label) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ApiError(404, `${label} not found.`, { code: "not_found" });
  }
  return id;
}

async function invoiceForRead(req, invoiceId) {
  const invoice = await prisma.invoice.findUnique({ where: { id: invoiceId } });
  if (!invoice) throw new ApiError(404, "Invoice not found.", { code: "not_found" });
  if (!STAFF_ROLES.includes(req.user.role)) {
    const vendor = await currentVendorFor(req.user);
    if (!vendor || vendor.id !== invoice.vendorId) {
      throw new ApiError(404, "Invoice not found.", { code: "not_found" });
    }
  }
  return invoice;
}

export const invoicePaymentsRouter = Router({ mergeParams: true });
invoicePaymentsRouter.use(requireAuth, requireRole("admin", "procurement", "manager", "vendor"));

invoicePaymentsRouter.get("/", async (req, res) => {
  const invoiceId = numericId(req.params.id, "Invoice");
  const invoice = await invoiceForRead(req, invoiceId);
  const revealInternal = STAFF_ROLES.includes(req.user.role);
  const payments = await prisma.payment.findMany({
    where: { invoiceId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { refunds: { orderBy: { createdAt: "asc" } } },
  });
  res.json({
    invoice: { id: invoice.id, number: invoice.number },
    settlement: settlementOut(invoice),
    items: payments.map((payment) => paymentOut(payment, { revealInternal })),
  });
});

invoicePaymentsRouter.post("/", requireRole(...PAY_ROLES), async (req, res) => {
  const invoiceId = numericId(req.params.id, "Invoice");
  const data = parse(paymentSchema, req.body);
  const result = await recordBankPayment({
    invoiceId,
    amount: data.amount,
    reference: data.reference,
    idempotencyKey: data.idempotencyKey,
    userId: req.user.id,
  });
  if (result.created) {
    await recordAudit(req, {
      action: "payment.recorded",
      entityType: "payment",
      entityId: result.payment.id,
      summary: `Recorded bank payment of ${result.payment.amount.toFixed(2)} ${result.payment.currency} for invoice ${result.invoice.number}.`,
      metadata: {
        invoiceId,
        amount: result.payment.amount.toFixed(2),
        currency: result.payment.currency,
        method: "bank",
      },
    });
    await invalidateCache("dashboard", "reports");
  }
  res.status(result.created ? 201 : 200).json({
    payment: paymentOut(result.payment),
    settlement: settlementOut(result.invoice),
    created: result.created,
  });
});

export const paymentRouter = Router();
paymentRouter.use(requireAuth);

paymentRouter.get("/config", requireRole("admin", "procurement", "manager", "vendor"), (_req, res) => {
  // Stripe routes are added independently; missing credentials never disable bank AP.
  res.json({
    stripeEnabled: false,
    publishableKey: null,
    currencies: (process.env.STRIPE_CURRENCIES || "USD,INR").split(",").map((value) => value.trim()).filter(Boolean),
  });
});

paymentRouter.post("/:id/refund", requireRole(...PAY_ROLES), async (req, res) => {
  const paymentId = numericId(req.params.id, "Payment");
  const data = parse(refundSchema, req.body);
  const result = await recordBankRefund({
    paymentId,
    amount: data.amount,
    reason: data.reason,
    idempotencyKey: data.idempotencyKey,
    userId: req.user.id,
  });
  if (result.created) {
    await recordAudit(req, {
      action: "payment.refunded",
      entityType: "payment",
      entityId: paymentId,
      summary: `Recorded refund of ${result.refund.amount.toFixed(2)} ${result.refund.currency} against payment ${paymentId}.`,
      metadata: {
        invoiceId: result.invoice.id,
        refundId: result.refund.id,
        amount: result.refund.amount.toFixed(2),
        currency: result.refund.currency,
      },
    });
    await invalidateCache("dashboard", "reports");
  }
  res.status(result.created ? 201 : 200).json({
    refund: refundOut(result.refund),
    payment: paymentOut({ ...result.payment, refunds: result.payment.refunds || [] }),
    settlement: settlementOut(result.invoice),
    created: result.created,
  });
});

export default paymentRouter;
