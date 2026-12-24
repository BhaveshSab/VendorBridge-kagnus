import express, { Router } from "express";
import { Prisma } from "@prisma/client";
import { ApiError } from "../auth.js";
import { invalidateCache } from "../cache.js";
import { prisma } from "../db.js";
import { lockedStripePayment, recordStripeRefund, recordStripeSettlement } from "../ledger.js";
import { checkoutMatchesInvoice, checkoutToIntent, constructStripeEvent, intentMatchesInvoice, stripeCheckoutData, stripeIntentData } from "../stripe.js";

const router = Router();
const SETTLED = ["succeeded", "partially_refunded", "refunded"];

async function claimEvent(event) {
  try {
    await prisma.stripeEvent.create({ data: { id: event.id, type: event.type, status: "processing" } });
    return "claimed";
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
  }
  const existing = await prisma.stripeEvent.findUniqueOrThrow({ where: { id: event.id } });
  if (existing.type !== event.type) throw new Error("Stripe event ID was reused for a different type.");
  if (existing.status === "processed") return "duplicate";
  // Never acknowledge a fresh concurrent claim before its ledger commit.
  if (existing.status === "processing" && Date.now() - existing.updatedAt.getTime() < 30_000) return "retry";
  await prisma.stripeEvent.update({ where: { id: event.id }, data: { status: "processing", failureMessage: null, processedAt: null } });
  return "claimed";
}

async function paymentForIntent(intent) {
  const metadataId = Number(intent.metadata?.paymentId);
  const found = await prisma.payment.findFirst({
    where: { OR: [{ stripePaymentIntentId: intent.id }, ...(Number.isInteger(metadataId) && metadataId > 0 ? [{ id: metadataId }] : [])] },
    select: { id: true },
  });
  if (!found) return null;
  return prisma.$transaction(async (tx) => {
    const { invoice, payment } = await lockedStripePayment(tx, found.id);
    const candidate = { ...payment, stripePaymentIntentId: intent.id };
    if (!intentMatchesInvoice(intent, candidate) || (payment.stripePaymentIntentId && payment.stripePaymentIntentId !== intent.id)) {
      throw new ApiError(422, "Stripe intent does not match the stored payment.", { code: "stripe_payment_mismatch" });
    }
    // Settled accounting and provider state are never rewritten by an older
    // callback. The row lock makes this check and any attachment atomic with
    // respect to recordStripeSettlement/recordStripeRefund.
    if (Boolean(payment.paidAt) || SETTLED.includes(payment.status)) return { ...payment, invoice };
    const updated = await tx.payment.update({ where: { id: payment.id }, data: stripeIntentData(intent), include: { refunds: true } });
    return { ...updated, invoice };
  }, { maxWait: 10000, timeout: 20000 });
}

async function paymentForCheckout(session) {
  const metadataId = Number(session.metadata?.paymentId);
  const found = await prisma.payment.findFirst({
    where: { OR: [{ stripeCheckoutSessionId: session.id }, ...(Number.isInteger(metadataId) && metadataId > 0 ? [{ id: metadataId }] : [])] },
    select: { id: true },
  });
  if (!found) return null;
  return prisma.$transaction(async (tx) => {
    const { invoice, payment } = await lockedStripePayment(tx, found.id);
    const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    const candidate = { ...payment, stripeCheckoutSessionId: session.id, stripePaymentIntentId: paymentIntentId || payment.stripePaymentIntentId };
    if (!checkoutMatchesInvoice(session, candidate, { requirePaid: session.payment_status === "paid" }) || (payment.stripeCheckoutSessionId && payment.stripeCheckoutSessionId !== session.id)) {
      throw new ApiError(422, "Stripe Checkout session does not match the stored payment.", { code: "stripe_payment_mismatch" });
    }
    // Attach provider identifiers only after all ownership and amount checks,
    // while holding the same locks as settlement. A stale unpaid/expired
    // callback must not overwrite a newer settled state.
    const alreadySettled = Boolean(payment.paidAt) || SETTLED.includes(payment.status);
    const data = alreadySettled
      ? {
          ...(payment.stripeCheckoutSessionId ? {} : { stripeCheckoutSessionId: session.id }),
          ...(payment.stripeCheckoutUrl ? {} : { stripeCheckoutUrl: session.url || null }),
          ...(!payment.stripePaymentIntentId && paymentIntentId ? { stripePaymentIntentId } : {}),
        }
      : stripeCheckoutData(session);
    const updated = await tx.payment.update({ where: { id: payment.id }, data, include: { refunds: true } });
    return { ...updated, invoice };
  }, { maxWait: 10000, timeout: 20000 });
}

async function processEvent(event) {
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
    case "checkout.session.expired": {
      const session = event.data.object;
      const payment = await paymentForCheckout(session);
      if (!payment) return { ignored: "unknown_or_mismatched_checkout_session" };
      await prisma.stripeEvent.update({ where: { id: event.id }, data: { paymentId: payment.id } });
      if (session.payment_status === "paid") {
        const result = await recordStripeSettlement({ paymentId: payment.id, intent: checkoutToIntent(session) });
        return { paymentId: payment.id, status: result.payment.status, created: result.created, checkoutSessionId: session.id };
      }
      if (payment.paidAt || SETTLED.includes(payment.status)) return { paymentId: payment.id, ignored: "already_settled" };
      const status = event.type === "checkout.session.async_payment_failed" ? "failed" : event.type === "checkout.session.expired" ? "canceled" : session.status === "complete" ? "processing" : "pending";
      const updated = await prisma.payment.updateMany({
        where: { id: payment.id, paidAt: null, status: { notIn: SETTLED } },
        data: {
          ...stripeCheckoutData(session),
          status,
          failureCode: status === "failed" ? "checkout_payment_failed" : null,
          failureMessage: status === "failed" ? "Stripe Checkout reported an asynchronous payment failure." : null,
        },
      });
      if (!updated.count) return { paymentId: payment.id, ignored: "already_settled" };
      return { paymentId: payment.id, status, checkoutSessionId: session.id };
    }
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
    case "payment_intent.processing": {
      const intent = event.data.object;
      const payment = await paymentForIntent(intent);
      if (!payment) return { ignored: "unknown_or_mismatched_payment_intent" };
      await prisma.stripeEvent.update({ where: { id: event.id }, data: { paymentId: payment.id } });
      if (event.type === "payment_intent.succeeded") {
        const result = await recordStripeSettlement({ paymentId: payment.id, intent });
        return { paymentId: payment.id, status: result.payment.status, created: result.created };
      }
      if (payment.paidAt || SETTLED.includes(payment.status)) return { paymentId: payment.id, ignored: "already_settled" };
      const status = event.type === "payment_intent.payment_failed" ? "failed" : event.type === "payment_intent.canceled" ? "canceled" : "processing";
      const updated = await prisma.payment.updateMany({
        where: { id: payment.id, paidAt: null, status: { notIn: SETTLED } },
        data: {
          status,
          ...stripeIntentData(intent),
          failureCode: status === "failed" ? intent.last_payment_error?.code || "card_failed" : null,
          failureMessage: status === "failed" ? String(intent.last_payment_error?.message || "Stripe could not process this payment.").slice(0, 500) : null,
        },
      });
      if (!updated.count) return { paymentId: payment.id, ignored: "already_settled" };
      return { paymentId: payment.id, status };
    }
    case "charge.refunded":
    case "charge.refund.updated": {
      const object = event.data.object;
      const refunds = event.type === "charge.refunded" ? object.refunds?.data || [] : [object];
      const intentId = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id;
      if (!intentId) throw new ApiError(422, "Stripe refund charge is missing its PaymentIntent.", { code: "stripe_refund_mismatch" });
      const payment = await prisma.payment.findUnique({ where: { stripePaymentIntentId: intentId }, include: { invoice: true, refunds: true } });
      if (!payment) return { ignored: "unknown_charge" };
      await prisma.stripeEvent.update({ where: { id: event.id }, data: { paymentId: payment.id } });
      const results = [];
      for (const refund of refunds) {
        // Current Stripe Refund objects omit livemode. constructStripeEvent has
        // already verified the event's top-level mode; use it only as a default
        // and preserve an explicit object mode so live refunds remain rejected.
        const result = await recordStripeRefund({ paymentId: payment.id, refund: { livemode: event.livemode, ...refund } });
        results.push({ refundId: refund.id, status: result.refund.status, posted: result.posted === true, created: result.created });
      }
      return { paymentId: payment.id, refunds: results };
    }
    default:
      return { ignored: event.type };
  }
}

/** Mounted before JSON, cookies, authentication and CORS; Stripe signs raw bytes. */
router.post("/stripe", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
  let event;
  try {
    event = constructStripeEvent(req.body, req.get("stripe-signature"));
  } catch (error) {
    const liveDisabled = error?.code === "stripe_live_mode_disabled";
    res.status(400).json({
      error: {
        message: liveDisabled ? "Live Stripe events are disabled; use test mode only." : "Invalid Stripe webhook signature or payload.",
        code: liveDisabled ? "stripe_live_mode_disabled" : "invalid_stripe_signature",
      },
    });
    return;
  }

  try {
    const claim = await claimEvent(event);
    if (claim === "duplicate") {
      res.json({ received: true, duplicate: true });
      return;
    }
    if (claim === "retry") {
      res.status(409).json({ error: { message: "This Stripe event is already being processed; retry shortly.", code: "stripe_event_processing" } });
      return;
    }
    const result = await processEvent(event);
    await prisma.stripeEvent.update({ where: { id: event.id }, data: { status: "processed", processedAt: new Date(), failureMessage: null } });
    if (!result.ignored) await invalidateCache("dashboard", "reports");
    res.json({ received: true, ...result });
  } catch (error) {
    try {
      await prisma.stripeEvent.updateMany({ where: { id: event.id, status: "processing" }, data: { status: "failed", failureMessage: String(error?.message || error).slice(0, 1000) } });
    } catch (receiptError) {
      console.error(`[stripe:webhook] could not save failure receipt ${event.id}`, receiptError);
    }
    const clientError = error?.status >= 400 && error?.status < 500;
    console.error(`[stripe:webhook] ${event.id} ${event.type}`, error);
    res.status(clientError ? error.status : 500).json({
      error: { message: clientError ? error.message : "Stripe event could not be processed; retry requested.", code: error?.code || "stripe_webhook_retry" },
    });
  }
});

export default router;
