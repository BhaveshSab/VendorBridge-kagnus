-- Checkout has asynchronous and expired states in addition to the original
-- manual-bank states. They remain non-settled and therefore have no refunds.
ALTER TABLE "payments" DROP CONSTRAINT "payments_status_check";
ALTER TABLE "payments" DROP CONSTRAINT "payments_money_check";

ALTER TABLE "payments" ADD CONSTRAINT "payments_status_check"
  CHECK ("status" IN ('pending', 'processing', 'succeeded', 'failed', 'canceled', 'partially_refunded', 'refunded'));

ALTER TABLE "payments" ADD CONSTRAINT "payments_money_check"
  CHECK (
    "amount" > 0 AND "amount_refunded" >= 0 AND "amount_refunded" <= "amount"
    AND (
      ("status" = 'refunded' AND "amount_refunded" = "amount")
      OR ("status" = 'partially_refunded' AND "amount_refunded" > 0 AND "amount_refunded" < "amount")
      OR ("status" IN ('pending', 'processing', 'failed', 'canceled') AND "amount_refunded" = 0)
      OR ("status" = 'succeeded' AND "amount_refunded" = 0)
    )
  );
