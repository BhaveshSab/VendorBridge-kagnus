# AP ledger and buyer-initiated Stripe Checkout

## Status and acceptance verification

The AP ledger, manual bank settlement, refunds, reconciliation, role-scoped UI, and buyer-initiated **Stripe test-mode hosted Checkout** are implemented. Automated verification uses PostgreSQL, the real Stripe SDK, signed webhooks, a loopback Stripe API double, and a real React browser.

Real-provider acceptance is separate from fixture verification. The current Production run is recorded in [Completed Production acceptance](#completed-production-acceptance); use [Resume with real Stripe test mode](#resume-with-real-stripe-test-mode) as the reproducible runbook for future runs. The loopback fixture is not a Stripe emulator and must never be represented as real Stripe verification.

Stripe Connect, destination charges, transfers, VendorBridge-to-vendor payouts, and vendor onboarding are deliberately **not** part of this flow. The buyer pays the vendor invoice on Stripe hosted Checkout; VendorBridge records the resulting settlement in its own AP ledger.

## Completed Production acceptance

The current Production deployment at <https://vendor-bridge-kagnus.vercel.app> passed real **Stripe test-mode** hosted-card acceptance. This was a real provider run, not the loopback fixture suite.

| Evidence | Recorded result |
| --- | --- |
| Deployment | Hotfix commit `4f5a9c0f38e098a7db16ab1ba601fc44b458aaa5`; deployment `dpl_4RVMxcV9jnPX7Fe1pNQVvRdkFZxY` is **READY/PROMOTED** with the Production alias assigned. Original commits `dc02889` and `bc1c8a2` are unchanged. |
| Hosted payment | `INV-0001`, invoice ID `1`, payment ID `2`: **100.00 INR** paid on `checkout.stripe.com` using Stripe's official `4242` test card. Checkout Session `cs_test_a0wsmI0gHn1TDtp1lLYeCZgFMZ5tbdbQc4Ey4ptll7xXD1MUf1c1GZ1tTj`; PaymentIntent `pi_3UqG3QPTKXAv7Bfw1I8lok55`; Charge `ch_3UqG3QPTKXAv7Bfw15z4fTs4`. |
| Refund | One **10.00 INR** refund, Stripe refund `re_3UqG3QPTKXAv7Bfw13rN25jf`, recorded as `succeeded`; payment ID `2` is `partially_refunded`. |
| Signed application receipts | Before the reviewer resent the existing failed Dashboard event: **9 total / 8 processed / 1 failed / 0 pending**. Final read-only verification: **9 total / 9 processed / 0 failed / 0 pending**. |
| Settlement and reversal | Gross settled **100.00 INR**, refunded **10.00 INR**, net settled **90.00 INR**, outstanding **494470.00 INR**. Exactly one balanced settlement journal (`6`) and one linked reversal journal (`7`, `reversalOfId: 6`) exist. |
| Idempotency | Admin reconciliation returned `created:false`; replay with the original refund idempotency key returned `created:false`; the webhook resend created no additional refund, journal, or balance change. |
| Reconciliation | INR AP, open items, bank and Stripe payment rails, global reconciliation, and trial balance all pass with zero variance. |
| Production UI | The invoice displays the ₹100 payment, ₹10 succeeded refund, `partially refunded` status, and ₹4,94,470 outstanding. The ledger displays enabled test Checkout and **9 processed / 0 failed / 0 pending**; no browser runtime errors were reported. |

The earlier ₹10 Checkout attempt is payment ID `1`, a **failed and unsettled** history row: Stripe rejected it because its converted value was below the provider minimum. It was not retried and caused no settlement or journal movement. The successful ₹100 card submission was not repeated. Final verification was read-only and did not create another payment, refund, idempotency key, endpoint, push, or deployment.

The hotfix accepts real-shaped Stripe Refund objects by validating the original PaymentIntent (or the verified top-level webhook event mode) instead of requiring a nonexistent `refund.livemode` field. Explicit live-mode refund objects and signed live-mode events remain rejected.

## Accounting contract

Invoice issue and settlement are separate from the invoice document lifecycle:

| Event | Debit | Credit |
| --- | --- | --- |
| Issue invoice | Expense / input tax, as applicable | Accounts payable (AP) |
| Bank settlement | AP | Original bank / cash rail |
| Stripe settlement | AP | Stripe clearing |
| Bank refund | Original bank / cash rail | AP |
| Stripe refund | Stripe clearing | AP |

For each currency independently:

```text
outstanding = invoice total − gross amount settled + amount refunded
AP credit balance = outstanding
original rail debit − credit = refunded − settled
```

Gross settled is not reduced when a refund is recorded. For example, a 115 INR invoice with 55 settled and 40 refunded has 100 INR outstanding, not 75 INR. A net-zero trial balance alone is not sufficient: `/api/ledger/reconciliation` independently checks open items, AP movement, and each original payment rail.

Journal entries and lines are append-only. PostgreSQL constraints and deferrable triggers enforce balanced entries, positive debit/credit XOR, currency agreement, and restrict deletion of accounting history. Disposable E2E cleanup drops and recreates only a guarded loopback schema; it never disables these triggers.

## Payment and role behavior

| Capability | Admin | Procurement | Manager | Vendor |
| --- | --- | --- | --- | --- |
| Read staff ledger, journals, trial balance and reconciliation | Yes | Yes | Yes | No |
| Read own invoice payment history, sanitized | No | No | No | Yes |
| Record manual bank settlement | Yes | Yes | No | No |
| Create buyer hosted Checkout | Yes | Yes | No | No |
| Refund an eligible payment | Yes | Yes | No | No |
| Server-side Stripe reconciliation | Yes | No | No | No |

- Checkout supports **USD and INR only**. Other ledger currencies retain manual bank settlement.
- Creation reserves the amount transactionally under the invoice row lock. Pending and processing reservations count toward available outstanding.
- The browser receives only a hosted Checkout URL and session ID. Success/cancel return URLs never post to the ledger.
- Only a verified webhook or authenticated admin server-side reconciliation can settle a Stripe payment.
- Checkout creation, webhook attachment, admin retrieval, settlement, and refund paths re-read state under the same invoice → payment lock order. Stale unpaid/expired responses cannot overwrite a committed settlement.
- Payment and refund idempotency keys are bound to their original payload. Reusing a key with a different payment, amount, reference, or reason conflicts before another provider call.
- Stripe event IDs are durable receipts. Exact replays do not post twice; a fresh concurrent claim is not acknowledged before its ledger commit.
- Vendor payment responses omit idempotency keys, provider IDs, internal failure details, and full references.

## Configuration

Hosted Checkout does **not** require a browser publishable key. Never expose the secret key or webhook signing secret through `VITE_*` variables.

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection used by Prisma and the ledger |
| `JWT_SECRET` | Yes | Signs the existing httpOnly session cookie |
| `PORT` | Local server | API/static server port; defaults to 4000 |
| `CLIENT_ORIGIN` | For Checkout | Public application origin used for success/cancel URLs and CORS; do not include an invoice path |
| `STRIPE_SECRET_KEY` | For Stripe | Must begin `sk_test_`; `sk_live_` is explicitly disabled |
| `STRIPE_WEBHOOK_SECRET` | For Stripe | Signing secret from Stripe CLI or the configured Stripe webhook endpoint |
| `EMAIL_DEV_OUTBOX=true` | Local email tests only | Writes development email to `.mail-outbox.jsonl`; ignored in production |
| `STRIPE_PUBLISHABLE_KEY` | Optional | Not needed for hosted Checkout |
| `STRIPE_API_BASE` | Fixture tests only | Loopback Stripe API double; **unset for real Stripe** and forbidden in production |

With credentials absent, `/api/payments/config` reports Stripe disabled and Checkout returns 503 without disabling manual bank AP. A live secret reports `live_disabled`. Signed live-mode events and explicitly live-mode refund objects are rejected even if someone possesses the test webhook secret. Current Stripe Refund objects omit `livemode`: admin refunds therefore retrieve and validate the original PaymentIntent with `livemode: false`, while webhook refunds inherit the already-verified top-level event mode only when the object omits its own mode.

## Automated verification

All database-resetting commands require a disposable loopback database whose name contains `e2e` or `test`. Review `DATABASE_URL` before running them. The self-contained suites restore the base demo seed afterward.

| Check | Final local result | Command / requirement |
| --- | ---: | --- |
| TypeScript | Pass | `npm run typecheck` |
| Production build | Pass | `npm run build` |
| Manual AP, refunds, locks, triggers, RBAC and keyless Checkout | **87/87** | `npm run test:e2e:payments-ledger` with the keyless app running and `APP_URL` set |
| Real-SDK/loopback Checkout API and deterministic races | **41/41** | `npm run test:e2e:stripe-checkout-api` |
| Signed webhook, refund and reconciliation lifecycle | **54/54** | `npm run test:e2e:stripe-webhooks` with the fixture and app running |
| Real React role/Checkout/refund/reconciliation browser flow | **21/21** | `npm run test:e2e:stripe-ui` with `CHROME_PATH` set |
| Legacy API smoke | **227/227** | `npm run test:api` with the intended demo seeders |
| Week 2 browser suite | **76/76** | `node scripts/e2e-week2.mjs` |
| Week 3 browser suite | **106/106** | `node scripts/e2e-week3.mjs` |
| Notification lifecycle | **49/49** | `npm run test:e2e:notifications` |
| Week 4 HTTP/browser/database suite | **80/80** | `npm run test:e2e:week4` |

The 41-check Checkout suite includes concurrent over-reservation, changed idempotency payloads, a paused Checkout response racing a paid webhook, a stale admin retrieval racing settlement, and a real-shaped Refund without `livemode` following verified PaymentIntent retrieval. The 21-check browser suite intercepts the fixture hosted navigation; it does not enter a card on Stripe.

For the legacy 227-check smoke suite, apply the documented demo data after the base seed and while the app is running:

```bash
npm run db:seed-demo
npm run db:seed-week4
npm run test:api
```

### Loopback signed-webhook suite

Use three separate shells. In each shell, first set `STRIPE_FIXTURE_SECRET` and `STRIPE_FIXTURE_WEBHOOK_SECRET` to locally generated test-only values; do not commit them. The commands below intentionally contain no credential literals. A publishable key is optional and unnecessary for hosted Checkout.

```bash
# Run in every shell after assigning the two local fixture values above:
export STRIPE_FIXTURE_SECRET
export STRIPE_FIXTURE_WEBHOOK_SECRET

# Shell 1: loopback Stripe API double
STRIPE_FIXTURE_STUB_PORT=4310 node scripts/lib/stripeFixtureServer.mjs

# Shell 2: app on port 4200, using the same disposable DATABASE_URL
PORT=4200 EMAIL_DEV_OUTBOX=true NODE_ENV=development \
STRIPE_SECRET_KEY="$STRIPE_FIXTURE_SECRET" \
STRIPE_WEBHOOK_SECRET="$STRIPE_FIXTURE_WEBHOOK_SECRET" \
STRIPE_API_BASE=http://127.0.0.1:4310 \
node server/index.js

# Shell 3: signed test harness
APP_URL=http://127.0.0.1:4200 \
STRIPE_SECRET_KEY="$STRIPE_FIXTURE_SECRET" \
STRIPE_WEBHOOK_SECRET="$STRIPE_FIXTURE_WEBHOOK_SECRET" \
npm run test:e2e:stripe-webhooks
```

`DATABASE_URL` and `JWT_SECRET` must also be set for the app and harness. The browser suite additionally needs `CHROME_PATH=/path/to/chrome` and free ports 4000 and 5174; it generates its own fixture secrets at runtime.

## Resume with real Stripe test mode

### 1. Provision a disposable target and real test configuration

Use a disposable database and a Stripe **test** key. Set at least:

```bash
DATABASE_URL=postgresql://user:password@host:5432/disposable_database
JWT_SECRET=a-long-random-local-secret
PORT=4000
EMAIL_DEV_OUTBOX=true                 # local development only
CLIENT_ORIGIN=http://localhost:4000  # or the public HTTPS app origin
STRIPE_SECRET_KEY=sk_test_replace_me
STRIPE_WEBHOOK_SECRET=whsec_replace_me
```

**Unset `STRIPE_API_BASE`.** Do not use the fixture bearer token, fixture webhook secret, or a live key. Apply the committed migrations and build:

```bash
npm run db:deploy
npm run build
node server/index.js
```

For a deployed target, set the same variables in the hosting provider, using its public HTTPS `CLIENT_ORIGIN`, and run its normal migration/build deployment. `vercel.json` runs Prisma generate, migration deploy, and the frontend build; `api/index.js` re-exports the Express app with a 30-second maximum duration.

### 2. Forward real signed events

The webhook endpoint is:

```text
/api/webhooks/stripe
```

For a local public tunnel or deployed HTTPS endpoint, use Stripe CLI, for example:

```bash
stripe listen --forward-to localhost:4000/api/webhooks/stripe
# or
stripe listen --forward-to https://your-public-app.example/api/webhooks/stripe
```

Copy the `whsec_...` value printed by Stripe CLI into `STRIPE_WEBHOOK_SECRET` for the receiving app and restart it. Alternatively, configure a webhook endpoint in Stripe Dashboard and use that endpoint's signing secret. The CLI/dashboard secret and the app secret must match. Keep the raw-body route accessible without browser authentication; signature verification is its authentication.

### 3. Perform the hosted card acceptance flow

1. Create an issued INR or USD invoice through the normal RFQ → quotation → approval → PO → invoice flow.
2. Sign in as the buyer (admin or procurement), open the invoice, and choose **Open buyer Checkout** in **Payments & settlement**.
3. Confirm the browser leaves VendorBridge for `https://checkout.stripe.com/...` in test mode. Complete the hosted page using an official Stripe test card, such as `4242 4242 4242 4242`, a future expiry, and any CVC/postal code. Do not use a real card.
4. Return to VendorBridge using both success and cancel URLs in separate attempts. Confirm the return itself never changes the ledger.
5. Confirm the real signed webhook arrives, the payment becomes `succeeded`, and exactly one Stripe settlement journal posts **Dr AP / Cr Stripe clearing**. Verify gross settled and outstanding in the UI and `/api/ledger/reconciliation`.
6. Replay/retry delivery and refresh the page. Confirm there is still only one payment settlement and one journal.
7. Submit a small refund through the UI. Confirm the real provider refund and signed refund event produce one **Dr Stripe clearing / Cr AP** reversal, and outstanding increases by the refunded amount.
8. As admin, run **Reconcile Stripe**. Confirm it agrees with the provider and does not duplicate settlement or refund journals. As procurement/manager/vendor, confirm the role restrictions listed above.
9. Inspect app/webhook logs for signature, mismatch, timeout, and retry errors. Confirm no Connect, destination, transfer, or payout fields appear in the Checkout request.

### 4. Deployed post-deploy checks

- `GET /api/health` reports `database: "connected"` after migrations.
- An authenticated `GET /api/payments/config` reports `stripeEnabled: true`, `mode: "test"`, `flow: "buyer_checkout"`, and only USD/INR.
- Unsigned, tampered, incorrectly signed, and live-mode webhook requests are rejected; a real test event is accepted and processed idempotently.
- Repeat the real hosted card, refund, and admin reconciliation flow against the deployed HTTPS origin. Check provider Dashboard events and application logs, not only the browser return page.
- Verify the deployed CSP still permits the hosted Stripe navigation and that no secret appears in the frontend bundle or browser configuration.

A real-provider run is complete only when the hosted payment, signed delivery, refund, admin reconciliation, and deployed ledger checks all pass. Otherwise, report the precise remaining step; never substitute fixture success or a browser return page for provider acceptance.
