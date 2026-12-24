import http from "node:http";

function assignPath(target, key, value) {
  const parts = key.replaceAll("]", "").split("[");
  let cursor = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    const next = parts[index + 1];
    if (cursor[part] === undefined) cursor[part] = /^\d+$/.test(next) ? [] : {};
    cursor = cursor[part];
  }
  cursor[parts.at(-1)] = value;
}

function formBody(raw) {
  const result = {};
  for (const [key, value] of new URLSearchParams(raw)) assignPath(result, key, value);
  return result;
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

/**
 * A tiny loopback-only Stripe API double for fixture tests. It is not a Stripe
 * emulator for production and is never mounted in the application server.
 */
export async function startStripeFixtureServer({ port = 0, secretKey = process.env.STRIPE_FIXTURE_SECRET } = {}) {
  if (!secretKey?.startsWith("sk_test_")) {
    throw new Error("The loopback fixture requires an injected test-only secret via secretKey or STRIPE_FIXTURE_SECRET.");
  }
  const sessions = new Map();
  const intents = new Map();
  const refunds = new Map();
  const requests = [];
  const idempotency = new Map();
  let sequence = 0;
  let pendingCheckoutGate = null;
  let activeCheckoutGate = null;
  let pendingCheckoutRetrieveGate = null;
  let activeCheckoutRetrieveGate = null;
  const stamp = () => `${Date.now().toString(36)}${(sequence += 1).toString(36)}`;

  // Test-only backpressure for deterministic Checkout/webhook race coverage.
  // The gate holds the fixture response, not the application or database.
  const pauseNextCheckoutCreate = () => {
    if (pendingCheckoutGate || activeCheckoutGate) throw new Error("A Checkout fixture gate is already active.");
    let markHeld;
    let release;
    const held = new Promise((resolve) => { markHeld = resolve; });
    const wait = new Promise((resolve) => { release = resolve; });
    const gate = { held, markHeld, wait, release };
    pendingCheckoutGate = gate;
    return { held, release: () => release() };
  };

  const pauseNextCheckoutRetrieve = () => {
    if (pendingCheckoutRetrieveGate || activeCheckoutRetrieveGate) throw new Error("A Checkout retrieval fixture gate is already active.");
    let markHeld;
    let release;
    const held = new Promise((resolve) => { markHeld = resolve; });
    const wait = new Promise((resolve) => { release = resolve; });
    const gate = { held, markHeld, wait, release };
    pendingCheckoutRetrieveGate = gate;
    return { held, release: () => release() };
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const body = raw && req.headers["content-type"]?.includes("application/x-www-form-urlencoded") ? formBody(raw) : raw ? JSON.parse(raw || "{}") : {};
    requests.push({ method: req.method, path: url.pathname, body, raw, authorization: req.headers.authorization || null, idempotencyKey: req.headers["idempotency-key"] || null });

    if (url.pathname === "/__fixture/state" && req.method === "GET") {
      return json(res, 200, { sessions: [...sessions.values()], intents: [...intents.values()], refunds: [...refunds.values()], requests });
    }
    if (url.pathname === "/__fixture/reset" && req.method === "POST") {
      sessions.clear(); intents.clear(); refunds.clear(); requests.length = 0; idempotency.clear();
      return json(res, 200, { ok: true });
    }
    const payMatch = /^\/__fixture\/sessions\/([^/]+)\/pay$/.exec(url.pathname);
    if (payMatch && req.method === "POST") {
      const session = sessions.get(payMatch[1]);
      if (!session) return json(res, 404, { error: { message: "Unknown fixture session" } });
      session.status = "complete";
      session.payment_status = "paid";
      const intent = intents.get(session.payment_intent);
      if (intent) { intent.status = "succeeded"; intent.amount_received = intent.amount; }
      return json(res, 200, session);
    }

    // Every simulated Stripe endpoint requires the injected fixture bearer token.
    if (req.headers.authorization !== `Bearer ${secretKey}`) {
      return json(res, 401, { error: { message: "Fixture bearer token required", type: "invalid_request_error" } });
    }

    if (url.pathname === "/v1/checkout/sessions" && req.method === "POST") {
      const key = req.headers["idempotency-key"];
      if (key && idempotency.has(key)) return json(res, 200, idempotency.get(key));
      const id = `cs_test_stub_${stamp()}`;
      const intentId = `pi_stub_${stamp()}`;
      const amount = Number(body.line_items?.[0]?.price_data?.unit_amount);
      const currency = String(body.line_items?.[0]?.price_data?.currency || "inr").toUpperCase();
      const session = {
        id,
        object: "checkout.session",
        mode: body.mode,
        status: "open",
        payment_status: "unpaid",
        client_reference_id: body.client_reference_id,
        customer_email: body.customer_email || null,
        amount_total: amount,
        currency: currency.toLowerCase(),
        payment_intent: intentId,
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        url: `https://checkout.stripe.com/pay/${id}`,
        success_url: body.success_url,
        cancel_url: body.cancel_url,
        metadata: body.metadata || {},
        line_items: body.line_items || [],
        payment_intent_data: body.payment_intent_data || {},
      };
      const intent = {
        id: intentId,
        object: "payment_intent",
        amount,
        amount_received: 0,
        currency: currency.toLowerCase(),
        status: "requires_payment_method",
        client_secret: `${intentId}_secret_fixture`,
        latest_charge: null,
        livemode: false,
        created: session.created,
        metadata: body.payment_intent_data?.metadata || body.metadata || {},
        last_payment_error: null,
      };
      sessions.set(id, session); intents.set(intentId, intent);
      if (key) idempotency.set(key, session);
      if (pendingCheckoutGate) {
        const gate = pendingCheckoutGate;
        pendingCheckoutGate = null;
        activeCheckoutGate = gate;
        gate.markHeld();
        await gate.wait;
        if (activeCheckoutGate === gate) activeCheckoutGate = null;
      }
      return json(res, 200, session);
    }

    const sessionMatch = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(url.pathname);
    if (sessionMatch && req.method === "GET") {
      const session = sessions.get(sessionMatch[1]);
      if (!session) return json(res, 404, { error: { message: "No such checkout session", type: "invalid_request_error" } });
      let responseSession = session;
      if (pendingCheckoutRetrieveGate) {
        const gate = pendingCheckoutRetrieveGate;
        pendingCheckoutRetrieveGate = null;
        activeCheckoutRetrieveGate = gate;
        // Capture the stale representation before releasing the test to pay the
        // session and deliver its webhook.
        responseSession = { ...session };
        gate.markHeld();
        await gate.wait;
        if (activeCheckoutRetrieveGate === gate) activeCheckoutRetrieveGate = null;
      }
      return json(res, 200, responseSession);
    }
    const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
    if (intentMatch && req.method === "GET") {
      const intent = intents.get(intentMatch[1]);
      return intent ? json(res, 200, intent) : json(res, 404, { error: { message: "No such payment intent", type: "invalid_request_error" } });
    }
    if (url.pathname === "/v1/refunds" && req.method === "POST") {
      const key = req.headers["idempotency-key"];
      if (key && idempotency.has(key)) return json(res, 200, idempotency.get(key));
      const id = `re_stub_${stamp()}`;
      const intent = intents.get(body.payment_intent);
      if (!intent) return json(res, 404, { error: { message: "No such payment intent", type: "invalid_request_error" } });
      const refund = {
        id,
        object: "refund",
        amount: Number(body.amount),
        currency: intent.currency,
        status: "succeeded",
        payment_intent: intent.id,
        // Match Stripe's current Refund object: mode belongs to the verified
        // PaymentIntent/event context, not to the Refund object itself.
        metadata: body.metadata || {},
        reason: null,
        failure_code: null,
        failure_message: null,
      };
      refunds.set(id, refund);
      if (key) idempotency.set(key, refund);
      return json(res, 200, refund);
    }
    const refundMatch = /^\/v1\/refunds\/([^/]+)$/.exec(url.pathname);
    if (refundMatch && req.method === "GET") {
      const refund = refunds.get(refundMatch[1]);
      return refund ? json(res, 200, refund) : json(res, 404, { error: { message: "No such refund", type: "invalid_request_error" } });
    }
    return json(res, 404, { error: { message: `Unhandled fixture path ${req.method} ${url.pathname}`, type: "invalid_request_error" } });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    port: actualPort,
    state: async () => (await (await fetch(`http://127.0.0.1:${actualPort}/__fixture/state`)).json()),
    paySession: async (id) => (await (await fetch(`http://127.0.0.1:${actualPort}/__fixture/sessions/${id}/pay`, { method: "POST" })).json()),
    pauseNextCheckoutCreate,
    pauseNextCheckoutRetrieve,
    close: () => {
      pendingCheckoutGate?.release();
      activeCheckoutGate?.release();
      pendingCheckoutRetrieveGate?.release();
      activeCheckoutRetrieveGate?.release();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fixture = await startStripeFixtureServer({ port: Number(process.env.STRIPE_FIXTURE_STUB_PORT || 4310) });
  console.log(`Stripe fixture API listening on ${fixture.url}`);
}
