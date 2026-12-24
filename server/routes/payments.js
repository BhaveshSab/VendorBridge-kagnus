import { Router } from "express";
import { z } from "zod";
import { recordAudit } from "../audit.js";
import { ApiError, currentVendorFor, parse, requireAuth, requireRole } from "../auth.js";
import { invalidateCache } from "../cache.js";
import { prisma } from "../db.js";
import {
  lockInvoice,
  lockedStripePayment,
  moneyInput,
  outstandingFor,
  paymentOut,
  recordBankPayment,
  recordBankRefund,
  recordStripeRefund,
  recordStripeSettlement,
  refundOut,
  settlementOut,
} from "../ledger.js";
import { STRIPE_MINOR_UNITS, checkoutMatchesInvoice, checkoutToIntent, intentMatchesInvoice, publicStripeConfig, stripeAppOrigin, stripeCheckoutData, stripeClient, stripeConfig, stripeIntentData, stripeMinorUnits } from "../stripe.js";

const PAY_ROLES = ["admin", "procurement"];
const STAFF_ROLES = ["admin", "procurement", "manager"];
const SETTLED = ["succeeded", "partially_refunded", "refunded"];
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
const stripeCheckoutSchema = z.object({
  amount: moneySchema,
  idempotencyKey: z.string().trim().min(8).max(120).regex(/^[A-Za-z0-9:_-]+$/, "Use letters, numbers, colon, underscore or dash."),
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

async function paymentForRead(req, paymentId) {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { invoice: true, refunds: { orderBy: { createdAt: "asc" } } },
  });
  if (!payment) throw new ApiError(404, "Payment not found.", { code: "not_found" });
  if (!STAFF_ROLES.includes(req.user.role)) {
    const vendor = await currentVendorFor(req.user);
    if (!vendor || vendor.id !== payment.invoice.vendorId) throw new ApiError(404, "Payment not found.", { code: "not_found" });
  }
  return payment;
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

invoicePaymentsRouter.post("/stripe-checkout", requireRole(...PAY_ROLES), async (req, res) => {
  const invoiceId = numericId(req.params.id, "Invoice");
  const data = parse(stripeCheckoutSchema, req.body);
  const amount = moneyInput(data.amount);
  const config = stripeConfig();
  const stripe = stripeClient();
  if (!stripe) {
    throw new ApiError(503, config.liveKey ? "Live Stripe mode is disabled. Use a test secret and test webhook secret." : "Stripe Checkout is not configured. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in test mode.", { code: config.liveKey ? "stripe_test_mode_required" : "stripe_not_configured" });
  }
  let origin;
  try {
    origin = stripeAppOrigin();
  } catch {
    throw new ApiError(503, "CLIENT_ORIGIN must be the public VendorBridge application origin.", { code: "stripe_not_configured" });
  }

  // Reserve against the locked invoice before the network call. Other bank and
  // Checkout requests therefore cannot reserve the same outstanding money.
  const reserved = await prisma.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    if (!["issued", "paid"].includes(invoice.status)) throw new ApiError(422, "Only an issued invoice can receive a settlement.", { code: "invoice_not_issued" });
    if (!Object.hasOwn(STRIPE_MINOR_UNITS, invoice.currency)) {
      throw new ApiError(422, `Stripe Checkout supports USD and INR, not ${invoice.currency}. Manual bank settlement remains available.`, { code: "stripe_currency_unsupported" });
    }
    const existing = await tx.payment.findUnique({ where: { idempotencyKey: data.idempotencyKey }, include: { refunds: true } });
    if (existing) {
      if (existing.invoiceId !== invoiceId || existing.method !== "stripe" || !existing.amount.equals(amount)) {
        throw new ApiError(409, "This idempotency key belongs to a different payment.", { code: "idempotency_key_conflict" });
      }
      return { invoice, payment: existing, created: false };
    }
    const pending = await tx.payment.aggregate({ where: { invoiceId, status: { in: ["pending", "processing"] } }, _sum: { amount: true } });
    const available = outstandingFor(invoice).minus(pending._sum.amount || 0);
    if (amount.gt(available)) throw new ApiError(422, `Payment exceeds the available outstanding amount of ${available.toFixed(2)} ${invoice.currency}.`, { code: "overpayment" });
    const payment = await tx.payment.create({
      data: { invoiceId, amount, currency: invoice.currency, method: "stripe", status: "pending", idempotencyKey: data.idempotencyKey, createdBy: req.user.id },
      include: { refunds: true },
    });
    return { invoice, payment, created: true };
  }, { maxWait: 10000, timeout: 20000 });

  let session;
  try {
    if (reserved.payment.stripeCheckoutSessionId) {
      session = await stripe.checkout.sessions.retrieve(reserved.payment.stripeCheckoutSessionId);
    } else {
      if (reserved.payment.stripePaymentIntentId) {
        throw new ApiError(409, "This payment already has a PaymentIntent. Use admin reconciliation rather than creating a second Checkout session.", { code: "stripe_checkout_exists" });
      }
      const metadata = { invoiceId: String(invoiceId), paymentId: String(reserved.payment.id), invoiceNumber: reserved.invoice.number };
      session = await stripe.checkout.sessions.create({
        mode: "payment",
        submit_type: "pay",
        client_reference_id: String(reserved.payment.id),
        customer_email: req.user.email || undefined,
        line_items: [{
          quantity: 1,
          price_data: {
            currency: reserved.invoice.currency.toLowerCase(),
            unit_amount: stripeMinorUnits(amount, reserved.invoice.currency),
            product_data: { name: `VendorBridge invoice ${reserved.invoice.number}`, description: "Buyer payment for a vendor invoice" },
          },
        }],
        metadata,
        payment_intent_data: { metadata },
        success_url: `${origin}/invoices/${invoiceId}?stripe=success`,
        cancel_url: `${origin}/invoices/${invoiceId}?stripe=cancelled`,
      }, { idempotencyKey: `vendorbridge:checkout:${data.idempotencyKey}` });
    }
    const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    const candidate = { ...reserved.payment, stripeCheckoutSessionId: session.id, stripePaymentIntentId: paymentIntentId || reserved.payment.stripePaymentIntentId };
    if (!checkoutMatchesInvoice(session, candidate) || !session.url) {
      throw new ApiError(422, "Stripe Checkout session does not match the reserved invoice payment.", { code: "stripe_payment_mismatch" });
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    await prisma.payment.updateMany({
      where: { id: reserved.payment.id, stripeCheckoutSessionId: null, paidAt: null, status: { notIn: SETTLED } },
      data: { status: "failed", failureCode: "stripe_checkout_failed", failureMessage: String(error?.message || "Stripe could not create Checkout.").slice(0, 500) },
    });
    throw new ApiError(502, "Stripe could not create or retrieve Checkout. Please retry with the same idempotency key.", { code: "stripe_upstream" });
  }

  // A creation/retrieval response is not a webhook. Serialize its final write
  // with settlement/refund using the same invoice -> payment lock order. A
  // separate re-read followed by UPDATE would still have a race window.
  const payment = await prisma.$transaction(async (tx) => {
    const { invoice, payment: current } = await lockedStripePayment(tx, reserved.payment.id);
    const currentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    const currentCandidate = { ...current, stripeCheckoutSessionId: session.id, stripePaymentIntentId: currentIntentId || current.stripePaymentIntentId };
    if ((current.stripeCheckoutSessionId && current.stripeCheckoutSessionId !== session.id) || !checkoutMatchesInvoice(session, currentCandidate)) {
      throw new ApiError(422, "Stripe Checkout session changed while the request was in flight.", { code: "stripe_payment_mismatch" });
    }
    const alreadySettled = Boolean(current.paidAt) || SETTLED.includes(current.status);
    if (alreadySettled && current.stripeCheckoutSessionId && current.stripeCheckoutUrl && (current.stripePaymentIntentId || !currentIntentId)) {
      return { ...current, invoice };
    }
    const updated = await tx.payment.update({
      where: { id: current.id },
      data: alreadySettled
        ? {
            ...(current.stripeCheckoutSessionId ? {} : { stripeCheckoutSessionId: session.id }),
            ...(current.stripeCheckoutUrl ? {} : { stripeCheckoutUrl: session.url }),
            ...(!current.stripePaymentIntentId && currentIntentId ? { stripePaymentIntentId: currentIntentId } : {}),
          }
        : {
            ...stripeCheckoutData(session),
            status: session.status === "expired" ? "canceled" : session.payment_status === "paid" ? "processing" : "pending",
            failureCode: null,
            failureMessage: null,
          },
      include: { refunds: true },
    });
    return { ...updated, invoice };
  }, { maxWait: 10000, timeout: 20000 });
  if (reserved.created) {
    await recordAudit(req, { action: "payment.stripe_checkout_created", entityType: "payment", entityId: payment.id, summary: `Created buyer Stripe Checkout for invoice ${reserved.invoice.number}.`, metadata: { invoiceId, amount: amount.toFixed(2), currency: payment.currency, stripeCheckoutSessionId: session.id } });
  }
  res.status(reserved.created ? 201 : 200).json({
    payment: paymentOut(payment),
    settlement: settlementOut(payment.invoice),
    checkoutUrl: session.url,
    checkoutSessionId: session.id,
    created: reserved.created,
    idempotentReplay: !reserved.created,
    message: "Complete the buyer payment on Stripe Checkout. The ledger updates only after a verified webhook or admin reconciliation.",
  });
});

export const paymentRouter = Router();
paymentRouter.use(requireAuth);

paymentRouter.get("/config", requireRole("admin", "procurement", "manager", "vendor"), (_req, res) => {
  // Missing credentials disable only Stripe; manual bank AP remains available.
  res.json(publicStripeConfig());
});

paymentRouter.get("/", requireRole(...STAFF_ROLES), async (req, res) => {
  const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize || "25"), 10) || 25));
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      include: { invoice: { select: { id: true, number: true, vendor: { select: { id: true, name: true } } } }, refunds: { orderBy: { createdAt: "asc" } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.payment.count(),
  ]);
  res.json({ items: items.map((payment) => ({ ...paymentOut(payment), invoice: payment.invoice })), total, page, pageSize });
});

paymentRouter.get("/:id", async (req, res) => {
  const payment = await paymentForRead(req, numericId(req.params.id, "Payment"));
  res.json({ payment: paymentOut(payment, { revealInternal: STAFF_ROLES.includes(req.user.role) }) });
});

paymentRouter.post("/:id/reconcile", requireRole("admin"), async (req, res) => {
  const paymentId = numericId(req.params.id, "Payment");
  let payment = await paymentForRead(req, paymentId);
  if (payment.method !== "stripe") throw new ApiError(422, "Only Stripe payments need provider reconciliation.", { code: "invalid_payment_method" });
  const stripe = stripeClient();
  if (!stripe) throw new ApiError(503, "Stripe Checkout is not configured in test mode.", { code: "stripe_not_configured" });

  let intent = null;
  let providerStatus = "unknown";
  try {
    if (payment.stripeCheckoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(payment.stripeCheckoutSessionId);
      providerStatus = `${session.status}/${session.payment_status}`;
      // The provider response can be older than a webhook that arrived while
      // the network call was in flight. Re-read and write under the settlement
      // locks instead of applying that stale snapshot to the current row.
      payment = await prisma.$transaction(async (tx) => {
        const { invoice, payment: current } = await lockedStripePayment(tx, paymentId);
        const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
        const candidate = { ...current, stripeCheckoutSessionId: session.id, stripePaymentIntentId: paymentIntentId || current.stripePaymentIntentId };
        if ((current.stripeCheckoutSessionId && current.stripeCheckoutSessionId !== session.id) || !checkoutMatchesInvoice(session, candidate, { requirePaid: session.payment_status === "paid" })) {
          throw new ApiError(422, "Stripe Checkout session does not match the stored payment.", { code: "stripe_payment_mismatch" });
        }
        const alreadySettled = Boolean(current.paidAt) || SETTLED.includes(current.status);
        const updated = await tx.payment.update({
          where: { id: paymentId },
          data: alreadySettled
            ? {
                ...(current.stripeCheckoutSessionId ? {} : { stripeCheckoutSessionId: session.id }),
                ...(current.stripeCheckoutUrl ? {} : { stripeCheckoutUrl: session.url || null }),
                ...(!current.stripePaymentIntentId && paymentIntentId ? { stripePaymentIntentId } : {}),
              }
            : {
                ...stripeCheckoutData(session),
                status: session.payment_status === "paid" ? "processing" : session.status === "expired" ? "canceled" : "pending",
              },
          include: { refunds: { orderBy: { createdAt: "asc" } } },
        });
        return { ...updated, invoice };
      }, { maxWait: 10000, timeout: 20000 });
      if (session.payment_status === "paid") intent = checkoutToIntent(session);
    } else if (payment.stripePaymentIntentId) {
      intent = await stripe.paymentIntents.retrieve(payment.stripePaymentIntentId);
      if (!intentMatchesInvoice(intent, payment)) throw new ApiError(422, "Stripe intent does not match the stored payment.", { code: "stripe_payment_mismatch" });
      providerStatus = intent.status;
    } else {
      throw new ApiError(409, "Retry the Checkout request with its original idempotency key first.", { code: "stripe_checkout_missing" });
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "Stripe could not retrieve this Checkout payment.", { code: "stripe_upstream" });
  }

  if (intent?.status === "succeeded") {
    const result = await recordStripeSettlement({ paymentId, intent, userId: req.user.id });
    await recordAudit(req, { action: "payment.reconciled", entityType: "payment", entityId: paymentId, summary: `Reconciled buyer Stripe payment for invoice ${payment.invoice.number}.`, metadata: { invoiceId: payment.invoiceId, stripePaymentIntentId: intent.id, stripeCheckoutSessionId: payment.stripeCheckoutSessionId, created: result.created } });
    await invalidateCache("dashboard", "reports");
    return res.json({ payment: paymentOut(result.payment), settlement: settlementOut(result.invoice), reconciled: true, created: result.created });
  }
  res.json({ payment: paymentOut(payment), settlement: settlementOut(payment.invoice), reconciled: false, providerStatus });
});

paymentRouter.post("/:id/refund", requireRole(...PAY_ROLES), async (req, res) => {
  const paymentId = numericId(req.params.id, "Payment");
  const data = parse(refundSchema, req.body);
  const existingPayment = await prisma.payment.findUnique({ where: { id: paymentId }, select: { method: true } });
  if (!existingPayment) throw new ApiError(404, "Payment not found.", { code: "not_found" });
  const result = existingPayment.method === "stripe"
    ? await recordStripeRefund({ paymentId, amount: data.amount, reason: data.reason, idempotencyKey: data.idempotencyKey, userId: req.user.id })
    : await recordBankRefund({ paymentId, amount: data.amount, reason: data.reason, idempotencyKey: data.idempotencyKey, userId: req.user.id });
  if (result.posted !== false) await invalidateCache("dashboard", "reports");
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
