-- Hosted Checkout is buyer-initiated. No Connect account, destination charge,
-- transfer, or payout fields are used; the session is only a payment rail.
ALTER TABLE "payments"
  ADD COLUMN "stripe_checkout_session_id" TEXT,
  ADD COLUMN "stripe_checkout_url" TEXT;

CREATE UNIQUE INDEX "payments_stripe_checkout_session_id_key"
  ON "payments"("stripe_checkout_session_id");
