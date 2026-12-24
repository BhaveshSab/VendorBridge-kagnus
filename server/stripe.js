import Stripe from "stripe";
import { toDecimal } from "./money.js";

export const STRIPE_MINOR_UNITS = { USD: 2, INR: 2 };
let cachedClient;
let cachedKey;

function stripeConnectionOptions() {
  const base = process.env.STRIPE_API_BASE?.trim();
  if (!base) return {};
  // A local stub is solely for disposable fixture verification. Never allow a
  // production process to redirect Stripe credentials to an arbitrary host.
  if (process.env.NODE_ENV === "production") throw new Error("STRIPE_API_BASE is forbidden in production.");
  const url = new URL(base);
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname) || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("STRIPE_API_BASE must be a loopback HTTP(S) fixture URL.");
  }
  return { host: url.hostname, port: url.port || (url.protocol === "https:" ? 443 : 80), protocol: url.protocol.slice(0, -1) };
}

export function stripeConfig() {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim() || "";
  const publishableKey = (process.env.STRIPE_PUBLISHABLE_KEY || process.env.VITE_STRIPE_PUBLISHABLE_KEY || "").trim();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim() || "";
  const testKey = secretKey.startsWith("sk_test_");
  const liveKey = secretKey.startsWith("sk_live_");
  // Hosted Checkout needs no browser publishable key. Test mode is deliberate:
  // this feature must never accidentally collect a real buyer payment.
  const enabled = Boolean(testKey && webhookSecret);
  return {
    secretKey,
    publishableKey: publishableKey || null,
    webhookSecret,
    enabled,
    liveKey,
    mode: liveKey ? "live_disabled" : enabled ? "test" : "disabled",
  };
}

export function stripeClient() {
  const { secretKey, enabled } = stripeConfig();
  if (!enabled) return null;
  const connection = stripeConnectionOptions();
  const connectionKey = `${secretKey}|${JSON.stringify(connection)}`;
  if (!cachedClient || cachedKey !== connectionKey) {
    cachedClient = new Stripe(secretKey, { maxNetworkRetries: 1, timeout: 8000, ...connection });
    cachedKey = connectionKey;
  }
  return cachedClient;
}

export function stripeAppOrigin() {
  const configured = (process.env.CLIENT_ORIGIN || "http://localhost:5173").split(",")[0].trim();
  const url = new URL(configured);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("CLIENT_ORIGIN must be a valid HTTP(S) application origin.");
  }
  return url.origin;
}

/** Amounts at the Stripe boundary are integer minor units, never binary floats. */
export function stripeMinorUnits(amount, currency) {
  const decimals = STRIPE_MINOR_UNITS[String(currency || "").toUpperCase()];
  if (decimals === undefined) throw new Error(`Unsupported Stripe currency: ${currency}`);
  const minor = toDecimal(amount).times(10 ** decimals);
  if (!minor.isInteger() || !Number.isSafeInteger(Number(minor.toFixed(0)))) {
    throw new Error(`${currency} does not support this fractional or oversized amount.`);
  }
  return Number(minor.toFixed(0));
}

export function fromStripeMinorUnits(minor, currency) {
  const decimals = STRIPE_MINOR_UNITS[String(currency || "").toUpperCase()];
  if (decimals === undefined || !Number.isSafeInteger(minor) || minor < 0) {
    throw new Error("Invalid Stripe amount or currency.");
  }
  return toDecimal(minor).dividedBy(10 ** decimals).toFixed(decimals);
}

export function constructStripeEvent(rawBody, signature, secret = stripeConfig().webhookSecret) {
  if (stripeConfig().liveKey) throw new Error("Live Stripe mode is disabled; use test mode only.");
  if (!secret) throw new Error("Stripe webhook secret is not configured.");
  if (!Buffer.isBuffer(rawBody) || !signature) throw new Error("Raw Stripe body and signature are required.");
  // Stripe's official primitive validates the HMAC and timestamp. Tests use its
  // companion header generator; production verification requires the real secret.
  const event = Stripe.webhooks.constructEvent(rawBody, signature, secret);
  if (event.livemode !== false) {
    const error = new Error("Live Stripe events are disabled; use test mode only.");
    error.code = "stripe_live_mode_disabled";
    throw error;
  }
  return event;
}

export function publicStripeConfig() {
  const config = stripeConfig();
  return {
    stripeEnabled: config.enabled,
    checkoutEnabled: config.enabled,
    publishableKey: config.enabled ? config.publishableKey : null,
    currencies: Object.keys(STRIPE_MINOR_UNITS),
    mode: config.mode,
    flow: "buyer_checkout",
  };
}

/** Only data needed to find and validate a PaymentIntent is persisted. */
export function stripeIntentData(intent) {
  const latestCharge = typeof intent.latest_charge === "string" ? intent.latest_charge : intent.latest_charge?.id;
  const charge = intent.latest_charge && typeof intent.latest_charge === "object" ? intent.latest_charge : null;
  return {
    ...(intent.id ? { stripePaymentIntentId: intent.id } : {}),
    ...(latestCharge || charge?.id ? { stripeChargeId: latestCharge || charge.id } : {}),
    ...(intent.client_secret !== undefined ? { stripeClientSecret: intent.client_secret || null } : {}),
    ...(intent.status ? { stripeStatus: intent.status } : {}),
    ...(Number.isSafeInteger(intent.amount) ? { stripeAmountMinor: intent.amount } : {}),
    ...(intent.currency ? { stripeCurrency: String(intent.currency).toUpperCase() } : {}),
  };
}

export function stripeCheckoutData(session) {
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  return {
    stripeCheckoutSessionId: session.id,
    stripeCheckoutUrl: session.url || null,
    ...(paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {}),
    ...(session.status ? { stripeStatus: session.status } : {}),
    ...(Number.isSafeInteger(session.amount_total) ? { stripeAmountMinor: session.amount_total } : {}),
    ...(session.currency ? { stripeCurrency: String(session.currency).toUpperCase() } : {}),
  };
}

export function intentMatchesInvoice(intent, payment) {
  const expectedMinor = stripeMinorUnits(payment.amount, payment.currency);
  return Boolean(intent.id) &&
    intent.id === payment.stripePaymentIntentId &&
    intent.amount === expectedMinor &&
    String(intent.currency || "").toUpperCase() === payment.currency &&
    intent.metadata?.invoiceId === String(payment.invoiceId) &&
    intent.metadata?.paymentId === String(payment.id) &&
    intent.livemode === false;
}

export function checkoutMatchesInvoice(session, payment, { requirePaid = false } = {}) {
  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  const expectedMinor = stripeMinorUnits(payment.amount, payment.currency);
  return session.mode === "payment" &&
    session.id === payment.stripeCheckoutSessionId &&
    session.client_reference_id === String(payment.id) &&
    session.amount_total === expectedMinor &&
    String(session.currency || "").toUpperCase() === payment.currency &&
    session.metadata?.invoiceId === String(payment.invoiceId) &&
    session.metadata?.paymentId === String(payment.id) &&
    session.livemode === false &&
    (!payment.stripePaymentIntentId || !paymentIntentId || payment.stripePaymentIntentId === paymentIntentId) &&
    (!requirePaid || (session.payment_status === "paid" && Boolean(paymentIntentId)));
}

/** Convert a paid Checkout Session to the common verified settlement input. */
export function checkoutToIntent(session) {
  const id = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (!id || session.payment_status !== "paid") throw new Error("A paid Checkout Session with a PaymentIntent is required.");
  return {
    id,
    amount: session.amount_total,
    amount_received: session.amount_total,
    currency: session.currency,
    status: "succeeded",
    livemode: session.livemode,
    created: session.created,
    latest_charge: null,
    metadata: session.metadata || {},
  };
}
