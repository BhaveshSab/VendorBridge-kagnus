-- Stripe payment state is provider metadata; invoice balances still come only
-- from verified, idempotent ledger postings in the AP migration.
ALTER TABLE "payments"
  ADD COLUMN "stripe_payment_intent_id" TEXT,
  ADD COLUMN "stripe_charge_id" TEXT,
  ADD COLUMN "stripe_client_secret" TEXT,
  ADD COLUMN "stripe_status" TEXT,
  ADD COLUMN "stripe_amount_minor" INTEGER,
  ADD COLUMN "stripe_currency" TEXT;

CREATE UNIQUE INDEX "payments_stripe_payment_intent_id_key"
  ON "payments"("stripe_payment_intent_id");

ALTER TABLE "payment_refunds"
  ADD COLUMN "stripe_refund_id" TEXT,
  ADD COLUMN "stripe_status" TEXT;

CREATE UNIQUE INDEX "payment_refunds_stripe_refund_id_key"
  ON "payment_refunds"("stripe_refund_id");

CREATE TABLE "stripe_events" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'processing',
  "payment_id" INTEGER,
  "failure_message" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processed_at" TIMESTAMPTZ(6),
  CONSTRAINT "stripe_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "stripe_events_status_check" CHECK ("status" IN ('processing', 'processed', 'failed'))
);

CREATE INDEX "stripe_events_status_created_at_idx"
  ON "stripe_events"("status", "created_at");
CREATE INDEX "stripe_events_payment_id_idx"
  ON "stripe_events"("payment_id");
