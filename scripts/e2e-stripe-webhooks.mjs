import Stripe from "stripe";
import { prisma } from "../server/db.js";
import { outstandingFor } from "../server/ledger.js";
import { disposableDatabase, resetDisposableDatabase } from "./lib/disposableDb.mjs";
import { TEST_ACCOUNTS, createPurchaseOrderFixture, httpClient, signIn } from "./lib/paymentFixtures.mjs";

const results = [];
let fatal = null;
let sequence = 0;
const unique = () => `${Date.now().toString(36)}-${process.pid.toString(36)}-${(sequence += 1).toString(36)}`;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || "";

function check(name, condition, detail = "") {
  const passed = Boolean(condition);
  results.push({ name, status: passed ? "PASS" : "FAIL", detail: String(detail) });
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  return passed;
}

async function expectStatus(name, response, status, predicate = null) {
  return check(name, response.status === status && (!predicate || predicate(response.body)), `status=${response.status}${response.status === status ? "" : ` body=${response.text.slice(0, 240)}`}`);
}

function signature(raw, secret = webhookSecret) {
  return Stripe.webhooks.generateTestHeaderString({ payload: raw.toString("utf8"), secret });
}

async function sendRaw(client, raw, header = signature(raw)) {
  return client("POST", "/webhooks/stripe", raw, {
    raw: true,
    headers: { "Content-Type": "application/json", "Stripe-Signature": header },
  });
}

async function sendEvent(client, type, object, options = {}) {
  const event = {
    id: options.id || `evt_${unique()}`,
    object: "event",
    api_version: "2026-01-01",
    created: Math.floor(Date.now() / 1000),
    livemode: options.livemode ?? false,
    type,
    data: { object },
  };
  const raw = Buffer.from(JSON.stringify(event));
  const header = signature(raw);
  const response = await sendRaw(client, options.tampered ? Buffer.concat([raw, Buffer.from(" ")]) : raw, options.badSignature ? header.replace(/v1=[0-9a-f]+/, "v1=0000") : header);
  return { event, raw, header, response };
}

function intentFor(payment, invoice, status = "succeeded") {
  return {
    id: payment.stripePaymentIntentId,
    object: "payment_intent",
    amount: payment.stripeAmountMinor,
    amount_received: status === "succeeded" ? payment.stripeAmountMinor : 0,
    currency: payment.currency.toLowerCase(),
    status,
    client_secret: payment.stripeClientSecret,
    latest_charge: status === "succeeded" ? `ch_${payment.stripePaymentIntentId}` : null,
    livemode: false,
    created: Math.floor(payment.createdAt.getTime() / 1000),
    metadata: { invoiceId: String(invoice.id), paymentId: String(payment.id), invoiceNumber: invoice.number },
    last_payment_error: status === "requires_payment_method" ? { code: "card_declined", message: "Fixture card declined." } : null,
  };
}

async function createStripePayment(invoice, amount, minor) {
  const id = `pi_fixture_${unique()}`;
  return prisma.payment.create({
    data: {
      invoiceId: invoice.id,
      amount,
      currency: invoice.currency,
      method: "stripe",
      status: "pending",
      idempotencyKey: `fixture-${unique()}`,
      stripePaymentIntentId: id,
      stripeClientSecret: `${id}_secret_fixture`,
      stripeStatus: "requires_payment_method",
      stripeAmountMinor: minor,
      stripeCurrency: invoice.currency,
    },
  });
}

async function createCheckoutPayment(invoice, amount, minor) {
  const sessionId = `cs_test_${unique()}`;
  const intentId = `pi_checkout_${unique()}`;
  return prisma.payment.create({
    data: {
      invoiceId: invoice.id,
      amount,
      currency: invoice.currency,
      method: "stripe",
      status: "pending",
      idempotencyKey: `checkout-fixture-${unique()}`,
      stripeCheckoutSessionId: sessionId,
      stripeCheckoutUrl: `https://checkout.stripe.com/pay/${sessionId}`,
      stripePaymentIntentId: intentId,
      stripeStatus: "open",
      stripeAmountMinor: minor,
      stripeCurrency: invoice.currency,
    },
  });
}

function checkoutFor(payment, invoice, { status = "complete", paymentStatus = "paid", amount = payment.stripeAmountMinor } = {}) {
  return {
    id: payment.stripeCheckoutSessionId,
    object: "checkout.session",
    mode: "payment",
    status,
    payment_status: paymentStatus,
    client_reference_id: String(payment.id),
    amount_total: amount,
    currency: payment.currency.toLowerCase(),
    payment_intent: payment.stripePaymentIntentId,
    livemode: false,
    created: Math.floor(payment.createdAt.getTime() / 1000),
    url: payment.stripeCheckoutUrl,
    metadata: { invoiceId: String(invoice.id), paymentId: String(payment.id), invoiceNumber: invoice.number },
  };
}

async function main() {
  disposableDatabase();
  if (!webhookSecret || !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    throw new Error("Run with fixture-only sk_test and webhook secrets; this suite never calls the live Stripe API.");
  }
  await resetDisposableDatabase(prisma);
  const anon = httpClient();
  const procurement = await signIn(...TEST_ACCOUNTS.procurement);
  const admin = await signIn(...TEST_ACCOUNTS.admin);
  const manager = await signIn(...TEST_ACCOUNTS.manager);
  const vendor = await signIn(...TEST_ACCOUNTS.vendor);

  console.log("\n== 1. Configuration and raw-body signature enforcement");
  await expectStatus("fixture Stripe config is explicitly test-mode", await vendor("GET", "/payments/config"), 200, (body) => body?.stripeEnabled === true && body?.mode === "test" && (process.env.STRIPE_PUBLISHABLE_KEY ? body?.publishableKey === process.env.STRIPE_PUBLISHABLE_KEY : body?.publishableKey === null));
  await expectStatus("unsigned webhook is rejected before authentication", await anon("POST", "/webhooks/stripe", {}, { headers: { "Content-Type": "application/json" } }), 400);
  const unknown = await sendEvent(anon, "vendorbridge.fixture_ignored", { id: "obj_fixture" });
  await expectStatus("correctly signed unknown event is acknowledged without a session", unknown.response, 200, (body) => body?.received === true && body?.ignored === "vendorbridge.fixture_ignored");
  await expectStatus("tampering with a signed raw body is rejected", (await sendEvent(anon, "vendorbridge.fixture_ignored", { id: "obj_tamper" }, { tampered: true })).response, 400);
  await expectStatus("an incorrect signature is rejected", (await sendEvent(anon, "vendorbridge.fixture_ignored", { id: "obj_bad_sig" }, { badSignature: true })).response, 400);
  await expectStatus("even a correctly signed live-mode event is disabled", (await sendEvent(anon, "vendorbridge.fixture_ignored", { id: "obj_live_mode" }, { livemode: true })).response, 400, (body) => body?.error?.code === "stripe_live_mode_disabled");

  console.log("\n== 2. Signed PaymentIntent success, replay and validation");
  const fixture = await createPurchaseOrderFixture(prisma);
  const generated = await procurement("POST", "/invoices", { purchaseOrderId: fixture.purchaseOrder.id });
  await expectStatus("real invoice fixture is issued and posted", generated, 201);
  const invoice = generated.body.invoice;
  const payment = await createStripePayment(invoice, "40.00", 4000);
  const success = await sendEvent(anon, "payment_intent.succeeded", intentFor(payment, invoice));
  await expectStatus("signed success settles through the webhook", success.response, 200, (body) => body?.received === true && body?.created === true && body?.status === "succeeded");
  let storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("settlement derives gross, outstanding and document state independently", storedInvoice.amountSettled.equals(40) && storedInvoice.amountRefunded.equals(0) && storedInvoice.settlementStatus === "partially_paid" && storedInvoice.status === "issued");
  const settlement = await prisma.journalEntry.findUniqueOrThrow({ where: { sourceKey: `payment:${payment.id}:settlement` }, include: { lines: { include: { account: true } } } });
  check("Stripe settlement posts Dr AP / Cr Stripe clearing", settlement.sourceType === "stripe_settlement" && settlement.lines.find((line) => line.account.code === "2000-AP")?.debit.equals(40) && settlement.lines.find((line) => line.account.code === "1010-STRIPE-CLEARING")?.credit.equals(40));
  const replay = await sendRaw(anon, success.raw, success.header);
  await expectStatus("exact event replay is acknowledged as a duplicate", replay, 200, (body) => body?.duplicate === true);
  check("replay creates no additional settlement or balance movement", (await prisma.journalEntry.count({ where: { paymentId: payment.id, sourceType: "stripe_settlement" } })) === 1 && (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(40));

  const wrongAmount = await sendEvent(anon, "payment_intent.succeeded", { ...intentFor(payment, invoice), amount: 4100, amount_received: 4100 });
  await expectStatus("amount-mismatched intent is rejected", wrongAmount.response, 422, (body) => body?.error?.code === "stripe_payment_mismatch");
  const wrongMetadata = await sendEvent(anon, "payment_intent.succeeded", { ...intentFor(payment, invoice), metadata: { invoiceId: String(invoice.id), paymentId: "999999" } });
  await expectStatus("metadata-mismatched intent is rejected", wrongMetadata.response, 422);
  check("rejected intents leave the original settlement unchanged", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(40) && (await prisma.journalEntry.count({ where: { paymentId: payment.id } })) === 1);

  console.log("\n== 3. Failure, late success and stale callback ordering");
  const second = await createStripePayment(invoice, "15.00", 1500);
  const failed = await sendEvent(anon, "payment_intent.payment_failed", intentFor(second, invoice, "requires_payment_method"));
  await expectStatus("signed card failure records a failed payment only", failed.response, 200, (body) => body?.status === "failed");
  check("failed intent reserves no settled balance and posts no journal", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(40) && (await prisma.journalEntry.count({ where: { paymentId: second.id } })) === 0);
  const lateSuccess = await sendEvent(anon, "payment_intent.succeeded", intentFor(second, invoice));
  await expectStatus("a later verified success can settle a previously failed intent", lateSuccess.response, 200, (body) => body?.created === true && body?.status === "succeeded");
  const stale = await sendEvent(anon, "payment_intent.processing", intentFor(second, invoice, "processing"));
  await expectStatus("stale processing callback cannot regress a settled payment", stale.response, 200, (body) => body?.ignored === "already_settled");
  check("two successful intents derive 55 settled and 60 outstanding", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(55));

  console.log("\n== 4. Signed partial, pending and full refund lifecycle");
  const refund = (id, amount, status = "succeeded") => ({
    id,
    object: "refund",
    amount,
    currency: "inr",
    status,
    payment_intent: payment.stripePaymentIntentId,
    // Real Stripe Refund objects omit livemode; the signed event supplies it.
    metadata: { reason: "Fixture refund" },
  });
  const partial = await sendEvent(anon, "charge.refund.updated", refund(`re_${unique()}`, 1000));
  await expectStatus("signed real-shaped refund without object livemode posts its reversal", partial.response, 200, (body) => body?.refunds?.[0]?.posted === true);
  storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("partial refund preserves gross settled and increases outstanding", storedInvoice.amountSettled.equals(55) && storedInvoice.amountRefunded.equals(10) && outstandingFor(storedInvoice).equals(70) && storedInvoice.settlementStatus === "partially_paid");
  const partialRow = await prisma.paymentRefund.findUniqueOrThrow({ where: { stripeRefundId: partial.event.data.object.id }, include: { journalEntry: { include: { lines: { include: { account: true } } } } } });
  check("refund posts Dr Stripe clearing / Cr AP and links the original entry", partialRow.journalEntry.lines.find((line) => line.account.code === "1010-STRIPE-CLEARING")?.debit.equals(10) && partialRow.journalEntry.lines.find((line) => line.account.code === "2000-AP")?.credit.equals(10) && partialRow.journalEntry.reversalOfId === settlement.id);
  const refundReplay = await sendRaw(anon, partial.raw, partial.header);
  await expectStatus("refund event replay is idempotent", refundReplay, 200, (body) => body?.duplicate === true);
  check("refund replay creates one refund and one reversal", (await prisma.paymentRefund.count({ where: { stripeRefundId: partialRow.stripeRefundId } })) === 1 && (await prisma.journalEntry.count({ where: { paymentId: payment.id, sourceType: "refund" } })) === 1);

  const pendingId = `re_${unique()}`;
  const pending = await sendEvent(anon, "charge.refund.updated", refund(pendingId, 500, "pending"));
  await expectStatus("pending provider refund is recorded without posting", pending.response, 200, (body) => body?.refunds?.[0]?.status === "pending" && body?.refunds?.[0]?.posted === false);
  check("pending refund does not change invoice refunded/outstanding totals", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountRefunded.equals(10));
  const pendingSucceeded = await sendEvent(anon, "charge.refund.updated", refund(pendingId, 500, "succeeded"));
  await expectStatus("later success posts the previously pending refund", pendingSucceeded.response, 200, (body) => body?.refunds?.[0]?.status === "succeeded" && body?.refunds?.[0]?.posted === true);
  const afterPendingSuccess = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("pending-to-success transition posts exactly one five-unit reversal", (await prisma.paymentRefund.count({ where: { stripeRefundId: pendingId, status: "succeeded", journalEntryId: { not: null } } })) === 1 && afterPendingSuccess.amountRefunded.equals(15) && outstandingFor(afterPendingSuccess).equals(75));

  const missingRefundIntent = await sendEvent(anon, "charge.refund.updated", { id: `re_${unique()}`, object: "refund", amount: 500, currency: "inr", status: "succeeded", metadata: {} });
  await expectStatus("refund without a PaymentIntent is rejected", missingRefundIntent.response, 422, (body) => body?.error?.code === "stripe_refund_mismatch");
  const liveRefund = await sendEvent(anon, "charge.refund.updated", { ...refund(`re_${unique()}`, 500), livemode: true });
  await expectStatus("live-mode refund object is rejected in test mode", liveRefund.response, 422, (body) => body?.error?.code === "stripe_refund_mismatch");
  check("invalid refund objects leave totals and refund rows unchanged", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountRefunded.equals(15) && (await prisma.paymentRefund.count({ where: { paymentId: payment.id } })) === 2);

  const remaining = await sendEvent(anon, "charge.refunded", { id: `ch_${unique()}`, object: "charge", payment_intent: payment.stripePaymentIntentId, refunds: { object: "list", data: [refund(`re_${unique()}`, 2500)] } });
  await expectStatus("aggregate charge.refunded completes the original payment refund", remaining.response, 200, (body) => body?.refunds?.[0]?.posted === true);
  const refundedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
  check("full refund marks only the payment refunded", refundedPayment.status === "refunded" && refundedPayment.amountRefunded.equals(40));
  storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("invoice has 15 net settled and derived outstanding is 100", storedInvoice.amountSettled.equals(55) && storedInvoice.amountRefunded.equals(40) && outstandingFor(storedInvoice).equals(100) && storedInvoice.settlementStatus === "partially_paid" && storedInvoice.status === "issued");

  console.log("\n== 5. Read scoping and independent reconciliation");
  const history = await vendor("GET", `/invoices/${invoice.id}/payments`);
  await expectStatus("vendor can read own sanitized Stripe history", history, 200, (body) => body?.items?.length === 2 && body?.items?.every((row) => !Object.hasOwn(row, "stripePaymentIntentId") && !Object.hasOwn(row, "idempotencyKey") && row.refunds.every((refundRow) => !Object.hasOwn(refundRow, "stripeRefundId"))));
  await expectStatus("manager cannot access admin reconciliation route", await manager("POST", `/payments/${payment.id}/reconcile`, {}), 403);
  const reconciliation = await manager("GET", "/ledger/reconciliation");
  await expectStatus("reconciliation proves open items and both rails agree", reconciliation, 200, (body) => body?.openItemsAgree === true && body?.reconciled === true && body?.items?.every((row) => row.openItemVariance === "0.00" && row.apVariance === "0.00" && row.rails.every((rail) => rail.variance === "0.00")));
  const eventCounts = await prisma.stripeEvent.groupBy({ by: ["status"], _count: { _all: true } });
  check("reconciliation exposes durable verified-event counts", reconciliation.body?.stripe?.enabled === true && reconciliation.body?.stripe?.events?.total === eventCounts.reduce((sum, row) => sum + row._count._all, 0) && reconciliation.body?.stripe?.events?.failed >= 2);

  console.log("\n== 6. Buyer-hosted Checkout Session webhooks");
  const checkoutPayment = await createCheckoutPayment(invoice, "20.00", 2000);
  const checkoutSuccess = await sendEvent(anon, "checkout.session.completed", checkoutFor(checkoutPayment, invoice));
  await expectStatus("signed paid Checkout Session settles the buyer payment", checkoutSuccess.response, 200, (body) => body?.created === true && body?.status === "succeeded" && body?.checkoutSessionId === checkoutPayment.stripeCheckoutSessionId);
  let checkoutInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("Checkout settlement preserves the refund-aware outstanding formula", checkoutInvoice.amountSettled.equals(75) && checkoutInvoice.amountRefunded.equals(40) && outstandingFor(checkoutInvoice).equals(80));
  const checkoutReplay = await sendRaw(anon, checkoutSuccess.raw, checkoutSuccess.header);
  await expectStatus("Checkout event replay is idempotent", checkoutReplay, 200, (body) => body?.duplicate === true);
  check("Checkout replay creates only one settlement journal", (await prisma.journalEntry.count({ where: { paymentId: checkoutPayment.id, sourceType: "stripe_settlement" } })) === 1);

  const asyncPayment = await createCheckoutPayment(invoice, "5.00", 500);
  const unpaid = await sendEvent(anon, "checkout.session.completed", checkoutFor(asyncPayment, invoice, { paymentStatus: "unpaid" }));
  await expectStatus("unpaid Checkout completion does not post the ledger", unpaid.response, 200, (body) => body?.status === "processing" && !body?.created);
  check("unpaid Checkout leaves settled and journal totals unchanged", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(75) && (await prisma.journalEntry.count({ where: { paymentId: asyncPayment.id } })) === 0);
  const asyncPaid = await sendEvent(anon, "checkout.session.async_payment_succeeded", checkoutFor(asyncPayment, invoice));
  await expectStatus("later async success settles the same Checkout payment", asyncPaid.response, 200, (body) => body?.created === true && body?.status === "succeeded");
  checkoutInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("async Checkout success updates outstanding exactly once", checkoutInvoice.amountSettled.equals(80) && outstandingFor(checkoutInvoice).equals(75));

  const expiredPayment = await createCheckoutPayment(invoice, "5.00", 500);
  const expired = await sendEvent(anon, "checkout.session.expired", checkoutFor(expiredPayment, invoice, { status: "expired", paymentStatus: "unpaid" }));
  await expectStatus("expired Checkout is canceled without a journal", expired.response, 200, (body) => body?.status === "canceled");
  check("expired Checkout has no settlement entry", (await prisma.journalEntry.count({ where: { paymentId: expiredPayment.id } })) === 0);
  const mismatchedCheckout = await sendEvent(anon, "checkout.session.completed", checkoutFor(expiredPayment, invoice, { amount: 501 }));
  await expectStatus("Checkout amount mismatch is rejected", mismatchedCheckout.response, 422, (body) => body?.error?.code === "stripe_payment_mismatch");

  const checkoutRefund = await sendEvent(anon, "charge.refund.updated", { id: `re_${unique()}`, object: "refund", amount: 500, currency: "inr", status: "succeeded", payment_intent: checkoutPayment.stripePaymentIntentId, metadata: { reason: "Checkout fixture refund" } });
  await expectStatus("refund against a Checkout PaymentIntent posts correctly", checkoutRefund.response, 200, (body) => body?.refunds?.[0]?.posted === true);
  checkoutInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("Checkout refund restores AP and increases outstanding", checkoutInvoice.amountRefunded.equals(45) && outstandingFor(checkoutInvoice).equals(80));
  const finalReconciliation = await manager("GET", "/ledger/reconciliation");
  await expectStatus("Checkout and refund rails still reconcile with zero variance", finalReconciliation, 200, (body) => body?.openItemsAgree === true && body?.reconciled === true && body?.items?.every((row) => row.openItemVariance === "0.00" && row.rails.every((rail) => rail.variance === "0.00")));
}

try {
  await main();
} catch (error) {
  fatal = error;
  check("suite completed without an unexpected error", false, error?.message || error);
  console.error(error);
} finally {
  try {
    await resetDisposableDatabase(prisma);
    check("disposable Stripe fixtures are cleaned and demo seed restored", (await prisma.account.count()) === 30 && (await prisma.stripeEvent.count()) === 0);
  } catch (error) {
    check("disposable Stripe cleanup succeeds", false, error?.message || error);
  }
  await prisma.$disconnect();
}

const passed = results.filter((row) => row.status === "PASS").length;
const failed = results.filter((row) => row.status === "FAIL").length;
console.log(`\n${passed} passed, ${failed} failed`);
if (fatal || failed > 0) process.exitCode = 1;
