import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Stripe from "stripe";
import puppeteer from "puppeteer-core";
import { prisma } from "../server/db.js";
import { outstandingFor } from "../server/ledger.js";
import { disposableDatabase, resetDisposableDatabase } from "./lib/disposableDb.mjs";
import { TEST_ACCOUNTS, createPurchaseOrderFixture, httpClient, signIn } from "./lib/paymentFixtures.mjs";
import { startStripeFixtureServer } from "./lib/stripeFixtureServer.mjs";

/**
 * Real React browser coverage with a loopback-only Stripe API double.
 * This is NOT real Stripe test-mode card verification. Hosted navigation is
 * intercepted, and settlement is performed only by a signed fixture webhook.
 *
 * Required: disposable DATABASE_URL and CHROME_PATH. Ports 4000/5174 must be
 * free because the repository Vite config proxies /api to port 4000.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const apiPort = 4000;
const appPort = 5174;
const apiBase = `http://127.0.0.1:${apiPort}`;
const appBase = `http://127.0.0.1:${appPort}`;
const fixtureSecret = `sk_test_${randomBytes(24).toString("hex")}`;
const webhookSecret = `whsec_${randomBytes(24).toString("hex")}`;
const jwtSecret = randomBytes(32).toString("hex");
const results = [];
const contexts = [];
const children = [];
const pageRequestHandlers = new WeakMap();
let browser = null;
let fixture = null;
let fatal = null;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function check(name, condition, detail = "") {
  const passed = Boolean(condition);
  results.push({ name, status: passed ? "PASS" : "FAIL", detail: String(detail) });
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  return passed;
}
function spawnLogged(args, env) {
  const entry = { child: null, log: "" };
  entry.child = spawn(process.execPath, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  entry.child.stdout.on("data", (chunk) => { entry.log += chunk.toString(); });
  entry.child.stderr.on("data", (chunk) => { entry.log += chunk.toString(); });
  children.push(entry);
  return entry;
}
async function waitForHttp(url, entry) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (entry.child.exitCode !== null && entry.child.exitCode !== undefined) throw new Error(`Process exited before ${url} was ready:\n${entry.log}`);
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {}
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${url}:\n${entry.log}`);
}
async function stopEntry(entry) {
  const child = entry.child;
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 4000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.kill("SIGTERM");
  });
}
async function preparePage(page) {
  const state = { handler: null };
  pageRequestHandlers.set(page, state);
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    const url = request.url();
    // The isolated test browser must not wait on third-party font CSS. This
    // does not affect application code, API requests or Checkout navigation.
    if (url.startsWith("https://fonts.googleapis.com/") || url.startsWith("https://fonts.gstatic.com/")) {
      request.abort().catch(() => {});
      return;
    }
    if (state.handler) state.handler(request);
    else request.continue().catch(() => {});
  });
}
async function textOf(page) {
  return page.evaluate(() => document.body.innerText);
}
async function waitText(page, text) {
  await page.waitForFunction((needle) => document.body.innerText.includes(needle), { timeout: 25000 }, text);
}
async function go(page, route, expectedText) {
  await page.goto(`${appBase}${route}`, { waitUntil: "domcontentloaded", timeout: 45000 });
  await waitText(page, expectedText);
  await delay(250);
}
async function clickText(page, selector, label) {
  const clicked = await page.evaluate(({ selector: sel, label: text }) => {
    const target = Array.from(document.querySelectorAll(sel)).find((node) => (node.textContent || "").trim() === text);
    if (!target) return false;
    target.click();
    return true;
  }, { selector, label });
  if (!clicked) throw new Error(`Could not find ${selector} with exact text ${label}`);
}
async function setInput(page, selector, value) {
  await page.focus(selector);
  await page.keyboard.down("Control");
  await page.keyboard.press("A");
  await page.keyboard.up("Control");
  await page.keyboard.press("Backspace");
  await page.type(selector, value);
}
async function loginViaUi(page, account) {
  const [email, password] = account;
  await page.goto(`${appBase}/login`, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForSelector("#email");
  await page.type("#email", email);
  await page.type("#password", password);
  await page.click('button[type="submit"]');
  await page.waitForFunction(() => location.pathname !== "/login", { timeout: 25000 });
  await waitText(page, "Dashboard");
}
async function newSession(account) {
  const context = await browser.createBrowserContext();
  contexts.push(context);
  const page = await context.newPage();
  await preparePage(page);
  await page.setViewport({ width: 1440, height: 1000 });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await loginViaUi(page, account);
  return { context, page, pageErrors };
}
async function waitForPayment(invoiceId) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const payment = await prisma.payment.findFirst({ where: { invoiceId, method: "stripe" }, orderBy: { id: "desc" } });
    if (payment) return payment;
    await delay(100);
  }
  throw new Error("Browser Checkout did not reserve a payment.");
}
async function sendCheckoutEvent(session) {
  const event = { id: `evt_ui_${Date.now()}_${Math.random().toString(36).slice(2)}`, object: "event", created: Math.floor(Date.now() / 1000), livemode: false, type: "checkout.session.completed", data: { object: session } };
  const raw = Buffer.from(JSON.stringify(event));
  const header = Stripe.webhooks.generateTestHeaderString({ payload: raw.toString("utf8"), secret: webhookSecret });
  return httpClient(apiBase)("POST", "/webhooks/stripe", raw, { raw: true, headers: { "Content-Type": "application/json", "Stripe-Signature": header } });
}

async function main() {
  disposableDatabase();
  if (!process.env.CHROME_PATH) throw new Error("Set CHROME_PATH to the disposable Chrome/Chromium binary for UI verification.");
  await resetDisposableDatabase(prisma);
  fixture = await startStripeFixtureServer({ port: 0, secretKey: fixtureSecret });
  const api = spawnLogged(["server/index.js"], {
    PORT: String(apiPort),
    DATABASE_URL: process.env.DATABASE_URL,
    JWT_SECRET: jwtSecret,
    EMAIL_DEV_OUTBOX: "true",
    CLIENT_ORIGIN: appBase,
    NODE_ENV: "development",
    STRIPE_SECRET_KEY: fixtureSecret,
    STRIPE_WEBHOOK_SECRET: webhookSecret,
    STRIPE_API_BASE: fixture.url,
  });
  const web = spawnLogged([path.join(root, "node_modules/vite/bin/vite.js"), "--host", "0.0.0.0", "--port", String(appPort), "--strictPort"], { NODE_ENV: "development" });
  await Promise.all([waitForHttp(`${apiBase}/api/health`, api), waitForHttp(appBase, web)]);

  const procurementApi = await signIn(...TEST_ACCOUNTS.procurement, apiBase);
  const fixtureRow = await createPurchaseOrderFixture(prisma);
  const created = await procurementApi("POST", "/invoices", { purchaseOrderId: fixtureRow.purchaseOrder.id });
  if (created.status !== 201) throw new Error(`Could not create browser invoice: ${created.status} ${created.text}`);
  const invoice = created.body.invoice;

  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox"] });
  const allPageErrors = [];

  console.log("\n== 1. Anonymous and vendor role scope");
  const anonymousContext = await browser.createBrowserContext();
  contexts.push(anonymousContext);
  const anonymous = await anonymousContext.newPage();
  await preparePage(anonymous);
  await anonymous.goto(`${appBase}/invoices/${invoice.id}`, { waitUntil: "domcontentloaded", timeout: 45000 });
  await anonymous.waitForFunction(() => location.pathname === "/login", { timeout: 20000 });
  check("anonymous invoice navigation redirects to login", new URL(anonymous.url()).pathname === "/login");
  await anonymousContext.close();
  contexts.splice(contexts.indexOf(anonymousContext), 1);

  const vendorSession = await newSession(TEST_ACCOUNTS.vendor);
  check("vendor navigation hides Payments & ledger", (await vendorSession.page.$$('a[href="/ledger"]')).length === 0);
  await go(vendorSession.page, `/invoices/${invoice.id}`, "Payments & settlement");
  const vendorText = await textOf(vendorSession.page);
  check("vendor invoice payment history is explicitly read-only", vendorText.includes("read-only") && vendorText.includes("excludes internal references"));
  check("vendor sees no bank, Checkout or refund controls", (await vendorSession.page.$("#bank-amount")) === null && (await vendorSession.page.$("#stripe-amount")) === null && !vendorText.includes("Open buyer Checkout") && !vendorText.includes("Record bank payment") && !vendorText.includes("Confirm refund"));
  await go(vendorSession.page, "/ledger", "You do not have access to this area");
  check("vendor direct ledger URL is denied by the role guard", !(await textOf(vendorSession.page)).includes("Derived account balances"));

  console.log("\n== 2. Manager read-only ledger and procurement Checkout");
  const managerSession = await newSession(TEST_ACCOUNTS.manager);
  await go(managerSession.page, `/invoices/${invoice.id}`, "Payments & settlement");
  const managerText = await textOf(managerSession.page);
  check("manager invoice is read-only with no payment controls", managerText.includes("manager role has read-only access") && (await managerSession.page.$("#bank-amount")) === null && (await managerSession.page.$("#stripe-amount")) === null);
  await go(managerSession.page, "/ledger", "AP & open-item reconciliation");
  check("manager can open derived ledger and reconciliation", (await textOf(managerSession.page)).includes("Derived account balances") && (await managerSession.page.$$('a[href="/ledger"]')).length > 0);

  const procurementSession = await newSession(TEST_ACCOUNTS.procurement);
  const page = procurementSession.page;
  await go(page, `/invoices/${invoice.id}`, "Buyer Stripe Checkout");
  await page.waitForSelector("#stripe-amount");
  check("procurement sees bank and hosted Checkout controls", (await page.$("#bank-amount")) !== null && (await page.$("#stripe-amount")) !== null);
  await setInput(page, "#stripe-amount", "40.00");
  check("browser Checkout amount is editable", (await page.$eval("#stripe-amount", (element) => element.value)) === "40.00", await page.$eval("#stripe-amount", (element) => element.value));
  const checkoutButtonState = await page.evaluate(() => {
    const button = Array.from(document.querySelectorAll("button")).find((node) => (node.textContent || "").trim() === "Open buyer Checkout");
    return button ? { disabled: button.disabled, text: button.textContent } : null;
  });
  check("browser Checkout button is enabled for a configured INR invoice", checkoutButtonState && checkoutButtonState.disabled === false, JSON.stringify(checkoutButtonState));

  let hostedUrl = "";
  const paymentPosts = [];
  pageRequestHandlers.get(page).handler = (request) => {
    const url = request.url();
    if (url.startsWith("https://checkout.stripe.com/")) {
      hostedUrl = url;
      request.abort().catch(() => {});
      return;
    }
    if (request.method() === "POST" && url.includes("/api/") && url.includes("/payments")) paymentPosts.push(url);
    request.continue().catch(() => {});
  };
  await clickText(page, "button", "Open buyer Checkout");
  for (let attempt = 0; attempt < 100 && !hostedUrl; attempt += 1) await delay(100);
  if (!hostedUrl) {
    console.error("Checkout click diagnostic:", JSON.stringify({ paymentPosts, text: (await textOf(page)).slice(-3000), url: page.url() }));
  }
  check("procurement opens only a Stripe-hosted HTTPS Checkout URL", Boolean(hostedUrl) && new URL(hostedUrl).protocol === "https:" && new URL(hostedUrl).hostname === "checkout.stripe.com", hostedUrl ? new URL(hostedUrl).hostname : "no navigation");
  const payment = await waitForPayment(invoice.id);
  const sessionId = hostedUrl ? new URL(hostedUrl).pathname.split("/").filter(Boolean).at(-1) : "";
  check("hosted navigation reserves but does not settle the payment", payment.stripeCheckoutSessionId === sessionId && payment.status === "pending" && !payment.paidAt && (await prisma.journalEntry.count({ where: { paymentId: payment.id } })) === 0 && (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(0));

  paymentPosts.length = 0;
  await go(page, `/invoices/${invoice.id}?stripe=success`, "Payments & settlement");
  await delay(400);
  check("browser success return never posts or settles", paymentPosts.length === 0 && (await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status === "pending" && (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).amountSettled.equals(0));

  console.log("\n== 3. Signed settlement, refund UI and admin reconciliation");
  const paidSession = await fixture.paySession(sessionId);
  const webhook = await sendCheckoutEvent(paidSession);
  check("signed fixture webhook settles the browser-created Checkout", webhook.status === 200 && webhook.body?.created === true && webhook.body?.status === "succeeded", `status=${webhook.status}`);
  await go(page, `/invoices/${invoice.id}`, "succeeded");
  check("procurement sees settled history but not admin reconciliation", !(await textOf(page)).includes("Reconcile Stripe"));

  await clickText(page, "button", "Refund");
  await page.waitForSelector(`#refund-amount-${payment.id}`);
  await setInput(page, `#refund-amount-${payment.id}`, "10.00");
  await setInput(page, `#refund-reason-${payment.id}`, "Browser fixture return");
  await clickText(page, "button", "Confirm refund");
  let refundedPayment = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    refundedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    if (refundedPayment.status === "partially_refunded") break;
    await delay(100);
  }
  const refundedInvoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  check("refund UI posts one original-rail reversal and restores outstanding", refundedPayment.status === "partially_refunded" && refundedInvoice.amountSettled.equals(40) && refundedInvoice.amountRefunded.equals(10) && outstandingFor(refundedInvoice).equals(85) && (await prisma.journalEntry.count({ where: { paymentId: payment.id, sourceType: "refund" } })) === 1, `${refundedPayment.status}/${outstandingFor(refundedInvoice)}`);

  const adminSession = await newSession(TEST_ACCOUNTS.admin);
  await go(adminSession.page, `/invoices/${invoice.id}`, "Reconcile Stripe");
  const adminText = await textOf(adminSession.page);
  check("admin sees refund and server-side Stripe reconciliation controls", adminText.includes("Refund") && adminText.includes("Reconcile Stripe") && adminText.includes("Open buyer Checkout"));
  await clickText(adminSession.page, "button", "Reconcile Stripe");
  await waitText(adminSession.page, "Stripe reconciliation finished");
  check("admin reconciliation is idempotent after webhook and refund", (await prisma.journalEntry.count({ where: { paymentId: payment.id, sourceType: "stripe_settlement" } })) === 1 && (await prisma.journalEntry.count({ where: { paymentId: payment.id, sourceType: "refund" } })) === 1);
  await go(adminSession.page, "/ledger", "Stripe test Checkout:");
  check("staff ledger shows enabled test Checkout and verified event totals", (await textOf(adminSession.page)).includes("enabled") && (await textOf(adminSession.page)).includes("verified events"));

  // Give asynchronous pageerror handlers a chance to flush before asserting.
  await delay(200);
  allPageErrors.push(...vendorSession.pageErrors, ...managerSession.pageErrors, ...procurementSession.pageErrors, ...adminSession.pageErrors);
  check("no browser runtime errors occurred in any role session", allPageErrors.length === 0, allPageErrors.join("; "));
  console.log("\nFixture-only UI verification complete; real Stripe hosted card entry remains a separate manual test.");
}

try {
  await main();
} catch (error) {
  fatal = error;
  check("suite completed without an unexpected error", false, error?.message || error);
  console.error(error);
  for (const entry of children) if (entry.log) console.error(entry.log.slice(-2500));
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (const entry of children.reverse()) await stopEntry(entry).catch(() => {});
  if (fixture) await fixture.close().catch(() => {});
  try {
    await resetDisposableDatabase(prisma);
    check("disposable browser fixtures are cleaned and demo seed restored", (await prisma.account.count()) === 30 && (await prisma.stripeEvent.count()) === 0);
  } catch (error) {
    check("disposable browser cleanup succeeds", false, error?.message || error);
  }
  await prisma.$disconnect();
}

const passed = results.filter((row) => row.status === "PASS").length;
const failed = results.filter((row) => row.status === "FAIL").length;
console.log(`\n${passed} passed, ${failed} failed`);
if (fatal || failed > 0) process.exitCode = 1;
