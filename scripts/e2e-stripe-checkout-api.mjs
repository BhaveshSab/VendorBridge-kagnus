import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Stripe from "stripe";
import { prisma } from "../server/db.js";
import { outstandingFor } from "../server/ledger.js";
import { publicStripeConfig, stripeClient } from "../server/stripe.js";
import { disposableDatabase, resetDisposableDatabase } from "./lib/disposableDb.mjs";
import { TEST_ACCOUNTS, createPurchaseOrderFixture, httpClient, signIn } from "./lib/paymentFixtures.mjs";
import { startStripeFixtureServer } from "./lib/stripeFixtureServer.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apiPort = Number(process.env.STRIPE_FIXTURE_API_PORT || 4211);
const base = `http://127.0.0.1:${apiPort}`;
const fixtureSecret = `sk_test_${randomBytes(24).toString("hex")}`;
const webhookSecret = `whsec_${randomBytes(24).toString("hex")}`;
const jwtSecret = randomBytes(32).toString("hex");
const results = [];
let fatal = null;
let child = null;
let fixture = null;
let childLog = "";

function check(name, condition, detail = "") {
  const passed = Boolean(condition);
  results.push({ name, status: passed ? "PASS" : "FAIL", detail: String(detail) });
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  return passed;
}
async function expectStatus(name, response, status, predicate = null) {
  return check(name, response.status === status && (!predicate || predicate(response.body)), `status=${response.status}${response.status === status ? "" : ` body=${response.text.slice(0, 260)}`}`);
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForApi() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`Fixture API exited early:\n${childLog}`);
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`Fixture API did not become ready:\n${childLog}`);
}

async function sendCheckoutEvent(client, session, type = "checkout.session.completed") {
  const event = { id: `evt_checkout_${Date.now()}_${Math.random().toString(36).slice(2)}`, object: "event", created: Math.floor(Date.now() / 1000), livemode: false, type, data: { object: session } };
  const raw = Buffer.from(JSON.stringify(event));
  const header = Stripe.webhooks.generateTestHeaderString({ payload: raw.toString("utf8"), secret: webhookSecret });
  const response = await client("POST", "/webhooks/stripe", raw, { raw: true, headers: { "Content-Type": "application/json", "Stripe-Signature": header } });
  return { event, raw, header, response };
}

async function makeInvoice(client, options = {}) {
  const fixtureRow = await createPurchaseOrderFixture(prisma, options);
  const response = await client("POST", "/invoices", { purchaseOrderId: fixtureRow.purchaseOrder.id });
  if (response.status !== 201) throw new Error(`Could not create invoice fixture: ${response.status} ${response.text}`);
  return response.body.invoice;
}

async function stopChild() {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 4000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
}

async function main() {
  disposableDatabase();
  await resetDisposableDatabase(prisma);
  fixture = await startStripeFixtureServer({ port: 0, secretKey: fixtureSecret });
  child = spawn(process.execPath, ["server/index.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(apiPort),
      DATABASE_URL: process.env.DATABASE_URL,
      JWT_SECRET: jwtSecret,
      EMAIL_DEV_OUTBOX: "true",
      CLIENT_ORIGIN: "http://127.0.0.1:5173",
      NODE_ENV: "development",
      STRIPE_SECRET_KEY: fixtureSecret,
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      STRIPE_API_BASE: fixture.url,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => { childLog += chunk.toString(); });
  child.stderr.on("data", (chunk) => { childLog += chunk.toString(); });
  await waitForApi();

  const anon = httpClient(base);
  const procurement = await signIn(...TEST_ACCOUNTS.procurement, base);
  const admin = await signIn(...TEST_ACCOUNTS.admin, base);
  const manager = await signIn(...TEST_ACCOUNTS.manager, base);
  const vendor = await signIn(...TEST_ACCOUNTS.vendor, base);

  console.log("\n== 1. Buyer Checkout creation and reservation");
  await expectStatus("Checkout config identifies test buyer flow", await vendor("GET", "/payments/config"), 200, (body) => body?.stripeEnabled === true && body?.mode === "test" && body?.flow === "buyer_checkout");
  const invoice = await makeInvoice(procurement);
  const key = `checkout-api-${Date.now()}`;
  const body = { amount: "40.00", idempotencyKey: key };
  await expectStatus("vendor cannot create a buyer Checkout", await vendor("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, body), 403);
  await expectStatus("manager cannot create a buyer Checkout", await manager("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, body), 403);
  const created = await procurement("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, body);
  await expectStatus("buyer Checkout creation returns hosted URL without settling", created, 201, (response) => response?.checkoutUrl?.startsWith("https://checkout.stripe.com/") && response?.payment?.status === "pending" && response?.settlement?.amountSettled === "0.00" && response?.settlement?.outstanding === "115.00");
  const paymentId = created.body?.payment?.id;
  const sessionId = created.body?.checkoutSessionId;
  check("Checkout creation stores provider IDs but no settlement journal", Boolean(paymentId && sessionId) && (await prisma.journalEntry.count({ where: { paymentId } })) === 0);
  let state = await fixture.state();
  const createRequest = state.requests.find((request) => request.method === "POST" && request.path === "/v1/checkout/sessions");
  check("Stripe request is buyer Checkout with invoice metadata and no Connect fields", createRequest && createRequest.body?.mode === "payment" && createRequest.body?.client_reference_id === String(paymentId) && createRequest.body?.customer_email === TEST_ACCOUNTS.procurement[0] && createRequest.body?.metadata?.invoiceId === String(invoice.id) && createRequest.body?.metadata?.paymentId === String(paymentId) && createRequest.body?.line_items?.[0]?.price_data?.unit_amount === "4000" && !/connect|destination|transfer_data|application_fee/i.test(createRequest.raw));
  check("Checkout return URLs stay on the configured application origin", createRequest?.body?.success_url === `http://127.0.0.1:5173/invoices/${invoice.id}?stripe=success` && createRequest?.body?.cancel_url === `http://127.0.0.1:5173/invoices/${invoice.id}?stripe=cancelled`);
  const replay = await procurement("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, body);
  await expectStatus("same Checkout key replays the same session", replay, 200, (response) => response?.payment?.id === paymentId && response?.checkoutSessionId === sessionId && response?.idempotentReplay === true);
  await expectStatus("same Checkout key with changed amount conflicts", await procurement("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, { ...body, amount: "41.00" }), 409);
  state = await fixture.state();
  check("Checkout retry does not create a second provider session", state.requests.filter((request) => request.method === "POST" && request.path === "/v1/checkout/sessions").length === 1);

  const raceInvoice = await makeInvoice(procurement);
  const [raceA, raceB] = await Promise.all([
    procurement("POST", `/invoices/${raceInvoice.id}/payments/stripe-checkout`, { amount: "100.00", idempotencyKey: `race-checkout-a-${Date.now()}` }),
    procurement("POST", `/invoices/${raceInvoice.id}/payments/stripe-checkout`, { amount: "100.00", idempotencyKey: `race-checkout-b-${Date.now()}` }),
  ]);
  check("row locks prevent concurrent Checkout over-reservation", [raceA.status, raceB.status].sort().join(",") === "201,422", `${raceA.status}/${raceB.status}`);
  check("losing Checkout reservation creates no payment or provider session", (await prisma.payment.count({ where: { invoiceId: raceInvoice.id } })) === 1);

  console.log("\n== 2. Verified webhook and admin reconciliation");
  await fixture.paySession(sessionId);
  state = await fixture.state();
  const paidSession = state.sessions.find((session) => session.id === sessionId);
  const webhook = await sendCheckoutEvent(anon, paidSession);
  await expectStatus("signed paid Checkout webhook posts buyer settlement", webhook.response, 200, (response) => response?.created === true && response?.status === "succeeded");
  let storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("webhook updates derived settlement but not invoice document status", storedInvoice.amountSettled.equals(40) && outstandingFor(storedInvoice).equals(75) && storedInvoice.status === "issued");
  const duplicate = await anon("POST", "/webhooks/stripe", webhook.raw, { raw: true, headers: { "Content-Type": "application/json", "Stripe-Signature": webhook.header } });
  await expectStatus("paid Checkout webhook replay is duplicate-safe", duplicate, 200, (response) => response?.duplicate === true);

  const fallback = await procurement("POST", `/invoices/${invoice.id}/payments/stripe-checkout`, { amount: "15.00", idempotencyKey: `checkout-fallback-${Date.now()}` });
  await expectStatus("second buyer Checkout is created for admin fallback", fallback, 201);
  const fallbackSessionId = fallback.body?.checkoutSessionId;
  const fallbackPaymentId = fallback.body?.payment?.id;
  await fixture.paySession(fallbackSessionId);
  await expectStatus("manager cannot use admin reconciliation", await manager("POST", `/payments/${fallbackPaymentId}/reconcile`, {}), 403);
  const reconciled = await admin("POST", `/payments/${fallbackPaymentId}/reconcile`, {});
  await expectStatus("admin server-side reconciliation settles a paid session", reconciled, 200, (response) => response?.reconciled === true && response?.created === true && response?.payment?.status === "succeeded");
  storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("webhook and admin fallback share one idempotent settlement path", storedInvoice.amountSettled.equals(55) && outstandingFor(storedInvoice).equals(60) && (await prisma.journalEntry.count({ where: { paymentId: fallbackPaymentId, sourceType: "stripe_settlement" } })) === 1);

  console.log("\n== 3. Checkout response versus paid/stale webhook race");
  const raceSettlementInvoice = await makeInvoice(procurement);
  const raceGate = fixture.pauseNextCheckoutCreate();
  let releaseRaceLock = null;
  let raceLockPromise = null;
  let pendingRaceResponse = null;
  let pendingRaceWebhook = null;
  try {
    let raceResponseFinished = false;
    pendingRaceResponse = procurement("POST", `/invoices/${raceSettlementInvoice.id}/payments/stripe-checkout`, { amount: "30.00", idempotencyKey: `race-settlement-${Date.now()}` })
      .then((response) => { raceResponseFinished = true; return response; });
    await raceGate.held;
    let raceState = await fixture.state();
    const unpaidRaceSession = raceState.sessions.find((session) => session.metadata?.invoiceId === String(raceSettlementInvoice.id));
    if (!unpaidRaceSession) throw new Error("The gated Checkout session was not created.");
    await fixture.paySession(unpaidRaceSession.id);
    raceState = await fixture.state();
    const paidRaceSession = raceState.sessions.find((session) => session.id === unpaidRaceSession.id);

    // Hold the same invoice row lock used by settlement. The older HTTP
    // response must not read/write payment state while this lock is held.
    let markRaceLocked;
    const raceLocked = new Promise((resolve) => { markRaceLocked = resolve; });
    raceLockPromise = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM invoices WHERE id = ${raceSettlementInvoice.id} FOR UPDATE`;
      markRaceLocked();
      await new Promise((resolve) => { releaseRaceLock = resolve; });
    }, { maxWait: 10000, timeout: 20000 });
    await raceLocked;
    raceGate.release();
    await delay(200);
    check("Checkout finalization serializes with the settlement invoice lock", raceResponseFinished === false, raceResponseFinished ? "response finished while invoice was locked" : "response waited for invoice lock");

    pendingRaceWebhook = sendCheckoutEvent(anon, paidRaceSession);
    await delay(50);
    releaseRaceLock();
    releaseRaceLock = null;
    await raceLockPromise;
    raceLockPromise = null;
    const [raceResponse, raceWebhook] = await Promise.all([pendingRaceResponse, pendingRaceWebhook]);
    pendingRaceResponse = null;
    pendingRaceWebhook = null;
    await expectStatus("raced Checkout creation completes without a stale pending response failure", raceResponse, 201);
    await expectStatus("raced paid webhook posts the settlement", raceWebhook.response, 200, (response) => response?.created === true && response?.status === "succeeded");
    const racedPayment = await prisma.payment.findFirstOrThrow({ where: { invoiceId: raceSettlementInvoice.id, method: "stripe" } });
    const racedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: raceSettlementInvoice.id } });
    check("race leaves one settled payment and one settlement journal", racedPayment.status === "succeeded" && Boolean(racedPayment.paidAt) && racedInvoice.amountSettled.equals(30) && (await prisma.journalEntry.count({ where: { paymentId: racedPayment.id, sourceType: "stripe_settlement" } })) === 1, `${racedPayment.status}/${racedInvoice.amountSettled}`);

    const staleExpired = await sendCheckoutEvent(anon, { ...unpaidRaceSession, status: "expired" }, "checkout.session.expired");
    await expectStatus("stale expired callback cannot overwrite settled state", staleExpired.response, 200, (response) => response?.ignored === "already_settled");
    const afterStale = await prisma.payment.findUniqueOrThrow({ where: { id: racedPayment.id } });
    check("stale callback preserves paidAt, status and settlement total", afterStale.status === "succeeded" && afterStale.paidAt?.getTime() === racedPayment.paidAt?.getTime() && (await prisma.invoice.findUniqueOrThrow({ where: { id: raceSettlementInvoice.id } })).amountSettled.equals(30));
  } finally {
    raceGate.release();
    if (releaseRaceLock) releaseRaceLock();
    if (raceLockPromise) await raceLockPromise.catch(() => {});
    if (pendingRaceWebhook) await pendingRaceWebhook.catch(() => {});
    if (pendingRaceResponse) await pendingRaceResponse.catch(() => {});
  }

  console.log("\n== 4. Stale admin retrieval versus settled webhook");
  const adminRaceInvoice = await makeInvoice(procurement);
  const adminRaceCreated = await procurement("POST", `/invoices/${adminRaceInvoice.id}/payments/stripe-checkout`, { amount: "20.00", idempotencyKey: `admin-race-${Date.now()}` });
  if (adminRaceCreated.status !== 201) throw new Error(`Could not create admin race Checkout: ${adminRaceCreated.status} ${adminRaceCreated.text}`);
  const adminRacePaymentId = adminRaceCreated.body.payment.id;
  const adminRaceSessionId = adminRaceCreated.body.checkoutSessionId;
  const retrieveGate = fixture.pauseNextCheckoutRetrieve();
  let pendingAdminReconcile = null;
  try {
    pendingAdminReconcile = admin("POST", `/payments/${adminRacePaymentId}/reconcile`, {});
    await retrieveGate.held;
    const adminRacePaidSession = await fixture.paySession(adminRaceSessionId);
    const adminRaceWebhook = await sendCheckoutEvent(anon, adminRacePaidSession);
    await expectStatus("webhook settles while admin retrieval is paused", adminRaceWebhook.response, 200, (response) => response?.created === true && response?.status === "succeeded");
    retrieveGate.release();
    const staleAdminResponse = await pendingAdminReconcile;
    pendingAdminReconcile = null;
    await expectStatus("stale admin retrieval returns current settled state", staleAdminResponse, 200, (response) => response?.reconciled === false && response?.payment?.status === "succeeded" && response?.settlement?.amountSettled === "20.00");
    const adminRacePayment = await prisma.payment.findUniqueOrThrow({ where: { id: adminRacePaymentId } });
    const adminRaceStoredInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: adminRaceInvoice.id } });
    check("stale admin response cannot regress paidAt, status or journals", adminRacePayment.status === "succeeded" && Boolean(adminRacePayment.paidAt) && adminRaceStoredInvoice.amountSettled.equals(20) && (await prisma.journalEntry.count({ where: { paymentId: adminRacePaymentId, sourceType: "stripe_settlement" } })) === 1, `${adminRacePayment.status}/${adminRaceStoredInvoice.amountSettled}`);
  } finally {
    retrieveGate.release();
    if (pendingAdminReconcile) await pendingAdminReconcile.catch(() => {});
  }

  console.log("\n== 5. Provider refund and currency/keyless safety");
  const refundBody = { amount: "10.00", reason: "Buyer return", idempotencyKey: `checkout-refund-${Date.now()}` };
  const requestCountBeforeRefund = (await fixture.state()).requests.length;
  const refunded = await procurement("POST", `/payments/${paymentId}/refund`, refundBody);
  await expectStatus("Stripe refund uses the original buyer PaymentIntent", refunded, 201, (response) => response?.refund?.amount === "10.00" && response?.refund?.status === "succeeded" && response?.settlement?.amountRefunded === "10.00");
  state = await fixture.state();
  const refundRequests = state.requests.slice(requestCountBeforeRefund);
  const intentVerificationIndex = refundRequests.findIndex((request) => request.method === "GET" && request.path === `/v1/payment_intents/${paidSession.payment_intent}`);
  const refundRequestIndex = refundRequests.findIndex((request) => request.method === "POST" && request.path === "/v1/refunds");
  const refundRequest = refundRequests[refundRequestIndex];
  check("real-shaped Refund without livemode follows verified test PaymentIntent retrieval", refunded.status === 201 && intentVerificationIndex >= 0 && refundRequestIndex > intentVerificationIndex && state.refunds.some((refund) => refund.id === refunded.body?.refund?.stripeRefundId && !Object.hasOwn(refund, "livemode")));
  check("refund request has fixed minor units and no Connect destination", refundRequest?.body?.amount === "1000" && refundRequest?.body?.payment_intent === paidSession.payment_intent && !/connect|destination|transfer_data/i.test(refundRequest.raw));
  const refundReplay = await procurement("POST", `/payments/${paymentId}/refund`, refundBody);
  await expectStatus("refund idempotency replay does not call Stripe again", refundReplay, 200, (response) => response?.refund?.id === refunded.body?.refund?.id);
  state = await fixture.state();
  check("refund retry creates one provider refund", state.requests.filter((request) => request.method === "POST" && request.path === "/v1/refunds").length === 1);
  await expectStatus("changed refund amount conflicts before provider call", await procurement("POST", `/payments/${paymentId}/refund`, { ...refundBody, amount: "11.00" }), 409);
  await expectStatus("refund key cannot be reused for another payment", await procurement("POST", `/payments/${fallbackPaymentId}/refund`, refundBody), 409);
  state = await fixture.state();
  check("refund key conflicts never reach Stripe", state.requests.filter((request) => request.method === "POST" && request.path === "/v1/refunds").length === 1);
  storedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("refund restores AP and derives outstanding as total − settled + refunded", storedInvoice.amountSettled.equals(55) && storedInvoice.amountRefunded.equals(10) && outstandingFor(storedInvoice).equals(70));

  const aedInvoice = await makeInvoice(procurement, { currency: "AED" });
  await expectStatus("unsupported Stripe currency is explicit and does not block bank AP", await procurement("POST", `/invoices/${aedInvoice.id}/payments/stripe-checkout`, { amount: "1.00", idempotencyKey: `aed-checkout-${Date.now()}` }), 422, (response) => response?.error?.code === "stripe_currency_unsupported");
  await expectStatus("manual bank AP still works for AED", await procurement("POST", `/invoices/${aedInvoice.id}/payments`, { amount: "1.00", idempotencyKey: `aed-bank-${Date.now()}` }), 201);

  const savedKey = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = `sk_live_${randomBytes(24).toString("hex")}`;
  const liveConfig = publicStripeConfig();
  check("live Stripe keys are disabled by policy", liveConfig.stripeEnabled === false && liveConfig.mode === "live_disabled" && stripeClient() === null);
  process.env.STRIPE_SECRET_KEY = savedKey;
}

try {
  await main();
} catch (error) {
  fatal = error;
  check("suite completed without an unexpected error", false, error?.message || error);
  console.error(error);
  if (childLog) console.error(childLog.slice(-5000));
} finally {
  try { await stopChild(); } catch (error) { check("fixture API stops cleanly", false, error?.message || error); }
  if (fixture) await fixture.close();
  try {
    await resetDisposableDatabase(prisma);
    check("disposable Checkout API fixtures are cleaned", (await prisma.account.count()) === 30 && (await prisma.stripeEvent.count()) === 0);
  } catch (error) {
    check("disposable Checkout API cleanup succeeds", false, error?.message || error);
  }
  await prisma.$disconnect();
}

const passed = results.filter((row) => row.status === "PASS").length;
const failed = results.filter((row) => row.status === "FAIL").length;
console.log(`\n${passed} passed, ${failed} failed`);
if (fatal || failed > 0) process.exitCode = 1;
