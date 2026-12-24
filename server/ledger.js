import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { ApiError } from "./auth.js";
import { prisma } from "./db.js";
import { moneyOut, roundMoney, toDecimal } from "./money.js";
import { fromStripeMinorUnits, intentMatchesInvoice, stripeClient, stripeIntentData, stripeMinorUnits } from "./stripe.js";

export const ACCOUNT = {
  CASH: "1000-CASH",
  STRIPE_CLEARING: "1010-STRIPE-CLEARING",
  AP: "2000-AP",
  EXPENSE: "5000-EXPENSE",
  INPUT_TAX: "1200-INPUT-TAX",
};

export const SETTLEMENT_SOURCE_TYPES = ["bank_settlement", "stripe_settlement"];

export function validationError(field, message, code = "validation_failed") {
  return new ApiError(422, message, { code, fields: { [field]: message } });
}

/** Parse a base-unit money value without ever doing binary floating-point math. */
export function moneyInput(value, field = "amount") {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) {
    throw validationError(field, "Enter a valid positive amount.");
  }
  const text = String(value).trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(text)) {
    throw validationError(field, "Enter a positive amount with at most two decimal places.");
  }
  let amount;
  try {
    amount = roundMoney(text);
  } catch {
    throw validationError(field, "Enter a valid positive amount.");
  }
  if (!amount.isFinite() || amount.lte(0)) {
    throw validationError(field, "Amount must be greater than zero.");
  }
  if (amount.gte("1000000000000")) {
    throw validationError(field, "Amount exceeds the supported DECIMAL(14,2) range.");
  }
  return amount;
}

export function idempotencyInput(value) {
  const key = String(value || "").trim() || randomUUID();
  if (key.length < 8 || key.length > 255) {
    throw validationError("idempotencyKey", "Idempotency key must be between 8 and 255 characters.");
  }
  return key;
}

export function settlementStatusFor(totalValue, settledValue, refundedValue) {
  const total = toDecimal(totalValue);
  const settled = toDecimal(settledValue);
  const refunded = toDecimal(refundedValue);
  const net = settled.minus(refunded);
  if (net.lte(0)) return "unpaid";
  if (net.gte(total) && total.gt(0)) return "paid";
  return "partially_paid";
}

export function outstandingFor(invoice) {
  return roundMoney(
    toDecimal(invoice.total).minus(toDecimal(invoice.amountSettled)).plus(toDecimal(invoice.amountRefunded)),
  );
}

export async function advisoryLock(tx, key) {
  await tx.$queryRaw(Prisma.sql`SELECT CAST(pg_advisory_xact_lock(hashtext(${String(key)})) AS TEXT) AS "lock"`);
}

/** Lock the invoice row before reading or changing any settlement totals. */
export async function lockInvoice(tx, invoiceId) {
  const rows = await tx.$queryRaw(Prisma.sql`SELECT id FROM invoices WHERE id = ${invoiceId} FOR UPDATE`);
  if (rows.length === 0) {
    throw new ApiError(404, "Invoice not found.", { code: "not_found" });
  }
  return tx.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
}

async function accountsFor(tx, currency, codes) {
  const accounts = await tx.account.findMany({ where: { currency, code: { in: codes } } });
  const byCode = new Map(accounts.map((account) => [account.code, account]));
  for (const code of codes) {
    if (!byCode.has(code)) {
      throw new ApiError(500, `Ledger account ${code} is missing for ${currency}.`, {
        code: "ledger_account_missing",
      });
    }
  }
  return byCode;
}

/**
 * Insert one balanced, immutable journal. The advisory lock makes retries and
 * concurrent delivery idempotent even when both callers reach this function before
 * either can see the other's uncommitted row.
 */
export async function postJournalEntry(
  tx,
  { sourceType, sourceKey, invoiceId = null, paymentId = null, reversalOfId = null, currency, memo, postedAt = new Date(), lines },
) {
  await advisoryLock(tx, `journal:${sourceKey}`);
  const existing = await tx.journalEntry.findUnique({
    where: { sourceKey },
    include: { lines: { include: { account: true } } },
  });
  if (existing) {
    if (existing.currency !== currency || existing.invoiceId !== invoiceId || existing.paymentId !== paymentId) {
      throw new ApiError(409, "The posting key was already used for different accounting data.", {
        code: "posting_key_conflict",
      });
    }
    return { entry: existing, created: false };
  }

  const codes = [...new Set(lines.map((line) => line.accountCode))];
  const accounts = await accountsFor(tx, currency, codes);
  const normalized = lines.map((line) => {
    const debit = roundMoney(line.debit || 0);
    const credit = roundMoney(line.credit || 0);
    if ((debit.gt(0) && credit.gt(0)) || (debit.lte(0) && credit.lte(0))) {
      throw new ApiError(500, "Each journal line must have exactly one positive debit or credit.", {
        code: "invalid_journal_line",
      });
    }
    return {
      accountId: accounts.get(line.accountCode).id,
      debit,
      credit,
      currency,
      description: line.description || null,
    };
  });
  const debits = normalized.reduce((sum, line) => sum.add(line.debit), toDecimal(0));
  const credits = normalized.reduce((sum, line) => sum.add(line.credit), toDecimal(0));
  if (normalized.length < 2 || !debits.equals(credits)) {
    throw new ApiError(500, "A journal entry needs at least two lines and equal debits and credits.", {
      code: "unbalanced_journal",
    });
  }

  const entry = await tx.journalEntry.create({
    data: {
      sourceType,
      sourceKey,
      invoiceId,
      paymentId,
      reversalOfId,
      currency,
      memo: String(memo).slice(0, 500),
      postedAt,
      lines: { create: normalized },
    },
    include: { lines: { include: { account: true } } },
  });
  return { entry, created: true };
}

/** Shared by migration backfill semantics and the existing invoice-creation transaction. */
export async function postInvoiceIssuedEntry(tx, invoice) {
  const total = toDecimal(invoice.total);
  if (total.lte(0)) {
    throw validationError("total", "A zero-total invoice cannot be posted to the double-entry ledger.", "invalid_invoice_total");
  }
  const expense = roundMoney(toDecimal(invoice.subtotal).plus(toDecimal(invoice.shippingAmount)));
  const tax = roundMoney(invoice.taxAmount);
  const lines = [];
  if (expense.gt(0)) {
    lines.push({ accountCode: ACCOUNT.EXPENSE, debit: expense, credit: 0, description: "Invoice expense including shipping" });
  }
  if (tax.gt(0)) {
    lines.push({ accountCode: ACCOUNT.INPUT_TAX, debit: tax, credit: 0, description: "Recoverable input tax" });
  }
  lines.push({ accountCode: ACCOUNT.AP, debit: 0, credit: total, description: "Vendor invoice payable" });

  return postJournalEntry(tx, {
    sourceType: "invoice_issued",
    sourceKey: `invoice_issued:${invoice.id}`,
    invoiceId: invoice.id,
    currency: invoice.currency,
    memo: `Invoice ${invoice.number} issued`,
    postedAt: invoice.issueDate || invoice.createdAt || new Date(),
    lines,
  });
}

export async function settlementJournalFor(tx, paymentId) {
  return tx.journalEntry.findFirst({
    where: { paymentId, sourceType: { in: SETTLEMENT_SOURCE_TYPES } },
    orderBy: { id: "asc" },
    include: { lines: { include: { account: true } } },
  });
}

export function settlementOut(invoice) {
  const outstanding = outstandingFor(invoice);
  return {
    status: invoice.settlementStatus,
    currency: invoice.currency,
    total: moneyOut(invoice.total),
    amountSettled: moneyOut(invoice.amountSettled),
    amountRefunded: moneyOut(invoice.amountRefunded),
    outstanding: moneyOut(outstanding),
  };
}

export function paymentOut(payment, { revealInternal = true } = {}) {
  const reference = payment.reference || null;
  const safeReference = reference
    ? reference.length <= 4
      ? "••••"
      : `••••${reference.slice(-4)}`
    : null;
  return {
    id: payment.id,
    invoiceId: payment.invoiceId,
    amount: moneyOut(payment.amount),
    currency: payment.currency,
    method: payment.method,
    status: payment.status,
    amountRefunded: moneyOut(payment.amountRefunded),
    refundableAmount: moneyOut(roundMoney(toDecimal(payment.amount).minus(toDecimal(payment.amountRefunded || 0)))),
    reference: revealInternal ? reference : safeReference,
    paidAt: payment.paidAt
      ? revealInternal
        ? payment.paidAt.toISOString()
        : payment.paidAt.toISOString().slice(0, 10)
      : null,
    createdAt: revealInternal ? payment.createdAt.toISOString() : payment.createdAt.toISOString().slice(0, 10),
    refunds: (payment.refunds || []).map((refund) => refundOut(refund, { revealInternal })),
    ...(revealInternal
      ? {
          idempotencyKey: payment.idempotencyKey,
          failureCode: payment.failureCode || null,
          failureMessage: payment.failureMessage || null,
          createdBy: payment.createdBy || null,
          updatedAt: payment.updatedAt.toISOString(),
          stripePaymentIntentId: payment.stripePaymentIntentId || null,
          stripeChargeId: payment.stripeChargeId || null,
        }
      : {}),
  };
}

export function refundOut(refund, { revealInternal = true } = {}) {
  return {
    id: refund.id,
    paymentId: refund.paymentId,
    amount: moneyOut(refund.amount),
    currency: refund.currency,
    status: refund.status,
    reason: revealInternal ? refund.reason || null : null,
    createdAt: revealInternal ? refund.createdAt.toISOString() : refund.createdAt.toISOString().slice(0, 10),
    ...(revealInternal
      ? {
          idempotencyKey: refund.idempotencyKey,
          journalEntryId: refund.journalEntryId || null,
          stripeRefundId: refund.stripeRefundId || null,
          failureCode: refund.failureCode || null,
          failureMessage: refund.failureMessage || null,
        }
      : {}),
  };
}

/** Record an immediately settled manual bank payment. */
export async function recordBankPayment({ invoiceId, amount: rawAmount, reference = null, idempotencyKey, userId }) {
  const amount = moneyInput(rawAmount);
  const key = idempotencyInput(idempotencyKey);
  try {
    return await prisma.$transaction(
      async (tx) => {
        const invoice = await lockInvoice(tx, invoiceId);
        if (!["issued", "paid"].includes(invoice.status)) {
          throw new ApiError(422, "Only an issued invoice can receive a settlement.", { code: "invoice_not_issued" });
        }
        const existing = await tx.payment.findUnique({
          where: { idempotencyKey: key },
          include: { refunds: { orderBy: { createdAt: "asc" } } },
        });
        if (existing) {
          const requestedReference = reference ? String(reference).trim().slice(0, 120) : "";
          if (existing.invoiceId !== invoiceId || existing.method !== "bank" || !toDecimal(existing.amount).equals(amount) || (existing.reference || "") !== requestedReference) {
            throw new ApiError(409, "This idempotency key belongs to a different payment.", {
              code: "idempotency_key_conflict",
            });
          }
          return { payment: existing, invoice, created: false };
        }

        const pending = await tx.payment.aggregate({
          where: { invoiceId, status: { in: ["pending", "processing"] } },
          _sum: { amount: true },
        });
        const reserved = toDecimal(pending._sum.amount || 0);
        const available = outstandingFor(invoice).minus(reserved);
        if (amount.gt(available)) {
          throw new ApiError(422, `Payment exceeds the outstanding amount of ${moneyOut(available)} ${invoice.currency}.`, {
            code: "overpayment",
            fields: { amount: `Enter no more than ${moneyOut(available)} ${invoice.currency}.` },
          });
        }

        const timestamp = new Date();
        const payment = await tx.payment.create({
          data: {
            invoiceId,
            amount,
            currency: invoice.currency,
            method: "bank",
            status: "succeeded",
            reference: reference ? String(reference).trim().slice(0, 120) : null,
            idempotencyKey: key,
            paidAt: timestamp,
            createdBy: userId,
          },
        });
        await postJournalEntry(tx, {
          sourceType: "bank_settlement",
          sourceKey: `payment:${payment.id}:settlement`,
          invoiceId,
          paymentId: payment.id,
          currency: invoice.currency,
          memo: `Bank settlement for invoice ${invoice.number}`,
          postedAt: timestamp,
          lines: [
            { accountCode: ACCOUNT.AP, debit: amount, credit: 0, description: "Settle vendor payable" },
            { accountCode: ACCOUNT.CASH, debit: 0, credit: amount, description: "Cash / bank paid" },
          ],
        });
        const amountSettled = roundMoney(toDecimal(invoice.amountSettled).plus(amount));
        const updatedInvoice = await tx.invoice.update({
          where: { id: invoiceId },
          data: {
            amountSettled,
            settlementStatus: settlementStatusFor(invoice.total, amountSettled, invoice.amountRefunded),
            updatedAt: timestamp,
          },
        });
        const fullPayment = await tx.payment.findUniqueOrThrow({
          where: { id: payment.id },
          include: { refunds: { orderBy: { createdAt: "asc" } } },
        });
        return { payment: fullPayment, invoice: updatedInvoice, created: true };
      },
      { maxWait: 10000, timeout: 20000 },
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError(409, "This idempotency key is already being used for another payment.", {
        code: "idempotency_key_conflict",
      });
    }
    throw error;
  }
}

/** Record an idempotent partial or full refund against the original payment rail. */
export async function recordBankRefund({ paymentId, amount: rawAmount, reason = null, idempotencyKey, userId }) {
  const amount = moneyInput(rawAmount);
  const key = idempotencyInput(idempotencyKey);
  try {
    return await prisma.$transaction(
      async (tx) => {
        const found = await tx.payment.findUnique({ where: { id: paymentId }, select: { invoiceId: true } });
        if (!found) throw new ApiError(404, "Payment not found.", { code: "not_found" });
        const invoice = await lockInvoice(tx, found.invoiceId);
        await tx.$queryRaw(Prisma.sql`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`);
        const payment = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          include: { refunds: { orderBy: { createdAt: "asc" } } },
        });
        const existing = await tx.paymentRefund.findUnique({
          where: { idempotencyKey: key },
          include: { payment: true },
        });
        if (existing) {
          const requestedReason = reason ? String(reason).trim().slice(0, 240) : "";
          if (existing.paymentId !== paymentId || !toDecimal(existing.amount).equals(amount) || (existing.reason || "") !== requestedReason) {
            throw new ApiError(409, "This idempotency key belongs to a different refund.", {
              code: "idempotency_key_conflict",
            });
          }
          return { refund: existing, payment, invoice, created: false };
        }
        if (payment.method !== "bank") {
          throw new ApiError(503, "Stripe refunds require Stripe configuration.", { code: "stripe_not_configured" });
        }
        if (payment.status === "pending" || payment.status === "failed" || !payment.paidAt) {
          throw new ApiError(409, "Only a succeeded payment can be refunded.", { code: "payment_not_succeeded" });
        }
        const remaining = roundMoney(toDecimal(payment.amount).minus(toDecimal(payment.amountRefunded)));
        if (amount.gt(remaining)) {
          throw new ApiError(422, `Refund exceeds the refundable amount of ${moneyOut(remaining)} ${payment.currency}.`, {
            code: "over_refund",
            fields: { amount: `Enter no more than ${moneyOut(remaining)} ${payment.currency}.` },
          });
        }
        const original = await settlementJournalFor(tx, paymentId);
        if (!original) {
          throw new ApiError(409, "The original settlement journal is missing.", { code: "settlement_journal_missing" });
        }
        const railLine = original.lines.find((line) => line.credit.gt(0));
        const railCode = railLine?.account.code;
        if (![ACCOUNT.CASH, ACCOUNT.STRIPE_CLEARING].includes(railCode)) {
          throw new ApiError(409, "The original payment rail could not be determined.", { code: "payment_rail_missing" });
        }

        const timestamp = new Date();
        const refund = await tx.paymentRefund.create({
          data: {
            paymentId,
            invoiceId: invoice.id,
            amount,
            currency: invoice.currency,
            status: "succeeded",
            reason: reason ? String(reason).trim().slice(0, 240) : null,
            idempotencyKey: key,
            createdBy: userId,
          },
        });
        const { entry } = await postJournalEntry(tx, {
          sourceType: "refund",
          sourceKey: `refund:${refund.id}`,
          invoiceId: invoice.id,
          paymentId,
          reversalOfId: original.id,
          currency: invoice.currency,
          memo: `Refund against invoice ${invoice.number}`,
          postedAt: timestamp,
          lines: [
            { accountCode: railCode, debit: amount, credit: 0, description: "Reverse the original payment rail" },
            { accountCode: ACCOUNT.AP, debit: 0, credit: amount, description: "Restore the vendor payable after refund" },
          ],
        });
        await tx.paymentRefund.update({ where: { id: refund.id }, data: { journalEntryId: entry.id } });
        const paymentRefunded = roundMoney(toDecimal(payment.amountRefunded).plus(amount));
        const updatedPayment = await tx.payment.update({
          where: { id: paymentId },
          data: {
            amountRefunded: paymentRefunded,
            status: paymentRefunded.equals(toDecimal(payment.amount)) ? "refunded" : "partially_refunded",
          },
          include: { refunds: { orderBy: { createdAt: "asc" } } },
        });
        const amountRefunded = roundMoney(toDecimal(invoice.amountRefunded).plus(amount));
        const updatedInvoice = await tx.invoice.update({
          where: { id: invoice.id },
          data: {
            amountRefunded,
            settlementStatus: settlementStatusFor(invoice.total, invoice.amountSettled, amountRefunded),
            updatedAt: timestamp,
          },
        });
        const fullRefund = await tx.paymentRefund.findUniqueOrThrow({ where: { id: refund.id } });
        return { refund: fullRefund, payment: updatedPayment, invoice: updatedInvoice, created: true };
      },
      { maxWait: 10000, timeout: 20000 },
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ApiError(409, "This idempotency key is already being used for another refund.", {
        code: "idempotency_key_conflict",
      });
    }
    throw error;
  }
}

export async function lockedStripePayment(tx, paymentId) {
  const found = await tx.payment.findUnique({ where: { id: paymentId }, select: { invoiceId: true } });
  if (!found) throw new ApiError(404, "Payment not found.", { code: "not_found" });
  const invoice = await lockInvoice(tx, found.invoiceId);
  await tx.$queryRaw(Prisma.sql`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`);
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: { refunds: { orderBy: { createdAt: "asc" } } },
  });
  if (payment.method !== "stripe") {
    throw new ApiError(422, "This operation requires a Stripe payment.", { code: "invalid_payment_method" });
  }
  return { invoice, payment };
}

/** Apply a verified successful PaymentIntent exactly once. */
export async function recordStripeSettlement({ paymentId, intent, userId = null }) {
  if (!intent || intent.status !== "succeeded") {
    throw new ApiError(409, "Only a successful Stripe PaymentIntent can be settled.", { code: "payment_not_succeeded" });
  }
  return prisma.$transaction(async (tx) => {
    const { invoice, payment } = await lockedStripePayment(tx, paymentId);
    if (!intentMatchesInvoice(intent, payment)) {
      throw new ApiError(422, "Stripe intent does not match the stored payment.", { code: "stripe_payment_mismatch" });
    }
    const original = await settlementJournalFor(tx, paymentId);
    if (original) {
      return { payment, invoice, entry: original, created: false };
    }
    if (!["issued", "paid"].includes(invoice.status)) {
      throw new ApiError(422, "Only an issued invoice can receive a settlement.", { code: "invoice_not_issued" });
    }
    const otherPending = await tx.payment.aggregate({
      where: { invoiceId: invoice.id, id: { not: paymentId }, status: { in: ["pending", "processing"] } },
      _sum: { amount: true },
    });
    const available = outstandingFor(invoice).minus(toDecimal(otherPending._sum.amount || 0));
    const amount = roundMoney(payment.amount);
    if (amount.gt(available)) {
      throw new ApiError(422, `Payment exceeds the available outstanding amount of ${moneyOut(available)} ${invoice.currency}.`, { code: "overpayment" });
    }
    const timestamp = new Date();
    const { entry } = await postJournalEntry(tx, {
      sourceType: "stripe_settlement",
      sourceKey: `payment:${paymentId}:settlement`,
      invoiceId: invoice.id,
      paymentId,
      currency: invoice.currency,
      memo: `Stripe settlement for invoice ${invoice.number}`,
      postedAt: timestamp,
      lines: [
        { accountCode: ACCOUNT.AP, debit: amount, credit: 0, description: "Settle vendor payable through Stripe" },
        { accountCode: ACCOUNT.STRIPE_CLEARING, debit: 0, credit: amount, description: "Stripe clearing paid" },
      ],
    });
    const amountSettled = roundMoney(toDecimal(invoice.amountSettled).plus(amount));
    const updatedInvoice = await tx.invoice.update({
      where: { id: invoice.id },
      data: { amountSettled, settlementStatus: settlementStatusFor(invoice.total, amountSettled, invoice.amountRefunded), updatedAt: timestamp },
    });
    const updatedPayment = await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: "succeeded",
        paidAt: intent.created ? new Date(intent.created * 1000) : timestamp,
        failureCode: null,
        failureMessage: null,
        createdBy: payment.createdBy || userId,
        ...stripeIntentData(intent),
      },
      include: { refunds: { orderBy: { createdAt: "asc" } } },
    });
    return { payment: updatedPayment, invoice: updatedInvoice, entry, created: true };
  }, { maxWait: 10000, timeout: 20000 });
}

/**
 * Create a provider refund when asked by an authenticated route, then apply the
 * provider object transactionally. Webhooks call the same function with their
 * verified refund object; pending refunds never change invoice balances.
 */
export async function recordStripeRefund({ paymentId, refund: suppliedRefund = null, amount: rawAmount = null, reason = null, idempotencyKey, userId = null }) {
  let refund = suppliedRefund;
  let key = idempotencyKey || refund?.metadata?.vendorbridgeKey || refund?.metadata?.idempotencyKey || (refund?.id ? `stripe:${refund.id}` : "");
  key = idempotencyInput(key);
  if (!refund) {
    const amount = moneyInput(rawAmount);
    const existing = await prisma.paymentRefund.findUnique({ where: { idempotencyKey: key }, include: { payment: { include: { invoice: true } } } });
    if (existing) {
      if (existing.paymentId !== paymentId || !existing.amount.equals(amount) || (existing.reason || "") !== String(reason || "").trim()) {
        // Never call the provider with a key already bound to different data.
        throw new ApiError(409, "This idempotency key belongs to a different refund.", { code: "idempotency_key_conflict" });
      }
      if (existing.status === "succeeded" || existing.status === "failed") {
        const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { refunds: { orderBy: { createdAt: "asc" } } } });
        const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: payment.invoiceId } });
        return { refund: existing, payment, invoice, created: false, posted: false };
      }
    }
    const payment = await prisma.payment.findUnique({ where: { id: paymentId }, include: { invoice: true, refunds: true } });
    if (!payment) throw new ApiError(404, "Payment not found.", { code: "not_found" });
    if (payment.method !== "stripe") throw new ApiError(422, "This operation requires a Stripe payment.", { code: "invalid_payment_method" });
    if (!["succeeded", "partially_refunded"].includes(payment.status) || !payment.paidAt) {
      throw new ApiError(409, "Only a succeeded payment can be refunded.", { code: "payment_not_succeeded" });
    }
    const remaining = roundMoney(toDecimal(payment.amount).minus(toDecimal(payment.amountRefunded)));
    if (amount.gt(remaining)) throw new ApiError(422, `Refund exceeds the refundable amount of ${moneyOut(remaining)} ${payment.currency}.`, { code: "over_refund" });
    const stripe = stripeClient();
    if (!stripe) throw new ApiError(503, "Stripe refunds require Stripe configuration.", { code: "stripe_not_configured" });
    if (!payment.stripePaymentIntentId) throw new ApiError(422, "Stripe refund is missing its original PaymentIntent.", { code: "stripe_refund_mismatch" });
    try {
      // Refund objects do not expose livemode in Stripe's current API. Verify
      // the original PaymentIntent instead of trusting an absent field or a
      // caller-supplied assertion. The explicit refund mode, when present,
      // still wins below so a live refund object can never be normalized away.
      const intent = await stripe.paymentIntents.retrieve(payment.stripePaymentIntentId);
      if (!intentMatchesInvoice(intent, payment)) {
        throw new ApiError(422, "Stripe PaymentIntent does not match the stored test payment.", { code: "stripe_payment_mismatch" });
      }
      refund = existing?.stripeRefundId
        ? await stripe.refunds.retrieve(existing.stripeRefundId)
        : await stripe.refunds.create({
            payment_intent: payment.stripePaymentIntentId,
            amount: stripeMinorUnits(amount, payment.currency),
            metadata: { paymentId: String(paymentId), invoiceId: String(payment.invoiceId), vendorbridgeKey: key, reason: String(reason || "").slice(0, 240) },
          }, { idempotencyKey: `vendorbridge:refund:${key}` });
      refund = { livemode: intent.livemode, ...refund };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, error?.message || "Stripe could not verify or create the refund.", { code: "stripe_upstream" });
    }
  }

  if (!refund?.id || refund.livemode !== false) {
    throw new ApiError(422, "Stripe refund must have an ID and belong to test mode.", { code: "stripe_refund_mismatch" });
  }
  const amount = toDecimal(fromStripeMinorUnits(refund.amount, String(refund.currency || "").toUpperCase()));
  return prisma.$transaction(async (tx) => {
    const { invoice, payment } = await lockedStripePayment(tx, paymentId);
    const refundIntentId = typeof refund.payment_intent === "string" ? refund.payment_intent : refund.payment_intent?.id;
    if (!refundIntentId || refundIntentId !== payment.stripePaymentIntentId || String(refund.currency || "").toUpperCase() !== payment.currency || amount.lte(0)) {
      throw new ApiError(422, "Stripe refund does not match the stored payment currency, intent or amount.", { code: "stripe_refund_mismatch" });
    }
    const existing = await tx.paymentRefund.findFirst({
      where: { OR: [{ stripeRefundId: refund.id }, { idempotencyKey: key }] },
    });
    if (existing && (existing.paymentId !== paymentId || !toDecimal(existing.amount).equals(amount) || existing.currency !== String(refund.currency).toUpperCase())) {
      throw new ApiError(409, "This Stripe refund belongs to different payment data.", { code: "idempotency_key_conflict" });
    }
    const refundStatus = refund.status || "succeeded";
    if (!["succeeded", "pending", "failed"].includes(refundStatus)) {
      throw new ApiError(422, "Unsupported Stripe refund status.", { code: "stripe_refund_status" });
    }
    if (existing?.status === "succeeded" || existing?.status === "failed" || refundStatus !== "succeeded") {
      const saved = existing && !["succeeded", "failed"].includes(existing.status) && existing.status !== refundStatus
        ? await tx.paymentRefund.update({
            where: { id: existing.id },
            data: {
              status: refundStatus,
              stripeStatus: refundStatus,
              failureCode: refund.failure_code || null,
              failureMessage: refund.failure_message || null,
            },
          })
        : existing || await tx.paymentRefund.create({
        data: {
          paymentId,
          invoiceId: invoice.id,
          amount,
          currency: invoice.currency,
          status: refundStatus,
          reason: String(refund.metadata?.reason || reason || refund.reason || "").slice(0, 240) || null,
          idempotencyKey: key,
          stripeRefundId: refund.id,
          stripeStatus: refundStatus,
          failureCode: refund.failure_code || null,
          failureMessage: refund.failure_message || null,
          createdBy: userId,
        },
      });
      const currentPayment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { refunds: { orderBy: { createdAt: "asc" } } } });
      return { refund: saved, payment: currentPayment, invoice, created: !existing, posted: false };
    }
    if (!["succeeded", "partially_refunded"].includes(payment.status) || !payment.paidAt) {
      throw new ApiError(409, "Only a succeeded payment can be refunded.", { code: "payment_not_succeeded" });
    }
    const remaining = roundMoney(toDecimal(payment.amount).minus(toDecimal(payment.amountRefunded)));
    if (amount.gt(remaining)) throw new ApiError(422, `Refund exceeds the refundable amount of ${moneyOut(remaining)} ${payment.currency}.`, { code: "over_refund" });
    const original = await settlementJournalFor(tx, paymentId);
    const railLine = original?.lines.find((line) => line.account.code === ACCOUNT.STRIPE_CLEARING && line.credit.gt(0));
    if (!original || !railLine) throw new ApiError(409, "The original Stripe settlement journal is missing.", { code: "settlement_journal_missing" });
    const timestamp = new Date();
    const saved = existing
      ? await tx.paymentRefund.update({ where: { id: existing.id }, data: { status: "succeeded", stripeStatus: "succeeded", stripeRefundId: refund.id, failureCode: null, failureMessage: null } })
      : await tx.paymentRefund.create({
          data: {
            paymentId,
            invoiceId: invoice.id,
            amount,
            currency: invoice.currency,
            status: "succeeded",
            stripeStatus: "succeeded",
            reason: String(refund.metadata?.reason || reason || refund.reason || "").slice(0, 240) || null,
            idempotencyKey: key,
            stripeRefundId: refund.id,
            createdBy: userId,
          },
        });
    const { entry } = await postJournalEntry(tx, {
      sourceType: "refund",
      sourceKey: `refund:${saved.id}`,
      invoiceId: invoice.id,
      paymentId,
      reversalOfId: original.id,
      currency: invoice.currency,
      memo: `Stripe refund against invoice ${invoice.number}`,
      postedAt: timestamp,
      lines: [
        { accountCode: ACCOUNT.STRIPE_CLEARING, debit: amount, credit: 0, description: "Reverse Stripe clearing after refund" },
        { accountCode: ACCOUNT.AP, debit: 0, credit: amount, description: "Restore vendor payable after Stripe refund" },
      ],
    });
    await tx.paymentRefund.update({ where: { id: saved.id }, data: { journalEntryId: entry.id } });
    const paymentRefunded = roundMoney(toDecimal(payment.amountRefunded).plus(amount));
    const updatedPayment = await tx.payment.update({
      where: { id: paymentId },
      data: { amountRefunded: paymentRefunded, status: paymentRefunded.equals(toDecimal(payment.amount)) ? "refunded" : "partially_refunded" },
      include: { refunds: { orderBy: { createdAt: "asc" } } },
    });
    const amountRefunded = roundMoney(toDecimal(invoice.amountRefunded).plus(amount));
    const updatedInvoice = await tx.invoice.update({
      where: { id: invoice.id },
      data: { amountRefunded, settlementStatus: settlementStatusFor(invoice.total, invoice.amountSettled, amountRefunded), updatedAt: timestamp },
    });
    return { refund: await tx.paymentRefund.findUniqueOrThrow({ where: { id: saved.id } }), payment: updatedPayment, invoice: updatedInvoice, created: !existing, posted: true };
  }, { maxWait: 10000, timeout: 20000 });
}
