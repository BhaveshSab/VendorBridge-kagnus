-- Vendor invoice settlement and double-entry accounts payable.
-- Document lifecycle (invoices.status) is deliberately unchanged.

ALTER TABLE "invoices"
    ADD COLUMN "settlement_status" TEXT NOT NULL DEFAULT 'unpaid',
    ADD COLUMN "amount_settled" DECIMAL(14,2) NOT NULL DEFAULT 0,
    ADD COLUMN "amount_refunded" DECIMAL(14,2) NOT NULL DEFAULT 0;

CREATE TABLE "accounts" (
    "id" SERIAL NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "accounts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payments" (
    "id" SERIAL NOT NULL,
    "invoice_id" INTEGER NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "amount_refunded" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "reference" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "failure_code" TEXT,
    "failure_message" TEXT,
    "paid_at" TIMESTAMP(3),
    "created_by" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "journal_entries" (
    "id" SERIAL NOT NULL,
    "source_type" TEXT NOT NULL,
    "source_key" TEXT NOT NULL,
    "invoice_id" INTEGER,
    "payment_id" INTEGER,
    "reversal_of_id" INTEGER,
    "currency" TEXT NOT NULL,
    "memo" TEXT NOT NULL,
    "posted_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "journal_entries_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "journal_lines" (
    "id" SERIAL NOT NULL,
    "journal_entry_id" INTEGER NOT NULL,
    "account_id" INTEGER NOT NULL,
    "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "description" TEXT,
    CONSTRAINT "journal_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "payment_refunds" (
    "id" SERIAL NOT NULL,
    "payment_id" INTEGER NOT NULL,
    "invoice_id" INTEGER NOT NULL,
    "journal_entry_id" INTEGER,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "failure_code" TEXT,
    "failure_message" TEXT,
    "created_by" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "payment_refunds_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "accounts_code_currency_key" ON "accounts"("code", "currency");
CREATE INDEX "accounts_currency_idx" ON "accounts"("currency");
CREATE UNIQUE INDEX "payments_idempotency_key_key" ON "payments"("idempotency_key");
CREATE INDEX "payments_invoice_id_created_at_idx" ON "payments"("invoice_id", "created_at");
CREATE INDEX "payments_status_idx" ON "payments"("status");
CREATE UNIQUE INDEX "journal_entries_source_key_key" ON "journal_entries"("source_key");
CREATE INDEX "journal_entries_invoice_id_posted_at_idx" ON "journal_entries"("invoice_id", "posted_at");
CREATE INDEX "journal_entries_payment_id_idx" ON "journal_entries"("payment_id");
CREATE INDEX "journal_entries_source_type_idx" ON "journal_entries"("source_type");
CREATE INDEX "journal_entries_currency_posted_at_idx" ON "journal_entries"("currency", "posted_at");
CREATE INDEX "journal_lines_journal_entry_id_idx" ON "journal_lines"("journal_entry_id");
CREATE INDEX "journal_lines_account_id_journal_entry_id_idx" ON "journal_lines"("account_id", "journal_entry_id");
CREATE UNIQUE INDEX "payment_refunds_journal_entry_id_key" ON "payment_refunds"("journal_entry_id");
CREATE UNIQUE INDEX "payment_refunds_idempotency_key_key" ON "payment_refunds"("idempotency_key");
CREATE INDEX "payment_refunds_payment_id_created_at_idx" ON "payment_refunds"("payment_id", "created_at");
CREATE INDEX "payment_refunds_invoice_id_idx" ON "payment_refunds"("invoice_id");
CREATE INDEX "invoices_settlement_status_idx" ON "invoices"("settlement_status");

ALTER TABLE "payments" ADD CONSTRAINT "payments_invoice_id_fkey"
    FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_invoice_id_fkey"
    FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_reversal_of_id_fkey"
    FOREIGN KEY ("reversal_of_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_journal_entry_id_fkey"
    FOREIGN KEY ("journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_account_id_fkey"
    FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_invoice_id_fkey"
    FOREIGN KEY ("invoice_id") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_journal_entry_id_fkey"
    FOREIGN KEY ("journal_entry_id") REFERENCES "journal_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "accounts" ADD CONSTRAINT "accounts_type_check"
    CHECK ("type" IN ('ASSET', 'LIABILITY', 'EXPENSE', 'EQUITY', 'REVENUE'));
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_currency_check"
    CHECK ("currency" IN ('INR', 'USD', 'AED', 'EUR', 'GBP', 'SGD'));
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_settlement_status_check"
    CHECK ("settlement_status" IN ('unpaid', 'partially_paid', 'paid'));
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_settlement_money_check"
    CHECK (
        "amount_settled" >= 0 AND "amount_refunded" >= 0
        AND "amount_refunded" <= "amount_settled"
        AND "amount_settled" - "amount_refunded" <= "total"
        AND (
            ("settlement_status" = 'unpaid' AND "amount_settled" = "amount_refunded")
            OR ("settlement_status" = 'partially_paid' AND "amount_settled" > "amount_refunded"
                AND "amount_settled" - "amount_refunded" < "total")
            OR ("settlement_status" = 'paid' AND "total" > 0
                AND "amount_settled" - "amount_refunded" = "total")
        )
    );
ALTER TABLE "payments" ADD CONSTRAINT "payments_method_check"
    CHECK ("method" IN ('bank', 'stripe'));
ALTER TABLE "payments" ADD CONSTRAINT "payments_status_check"
    CHECK ("status" IN ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded'));
ALTER TABLE "payments" ADD CONSTRAINT "payments_money_check"
    CHECK (
        "amount" > 0 AND "amount_refunded" >= 0 AND "amount_refunded" <= "amount"
        AND (
            ("status" = 'refunded' AND "amount_refunded" = "amount")
            OR ("status" = 'partially_refunded' AND "amount_refunded" > 0 AND "amount_refunded" < "amount")
            OR ("status" IN ('pending', 'succeeded', 'failed') AND "amount_refunded" = 0)
        )
    );
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_status_check"
    CHECK ("status" IN ('pending', 'succeeded', 'failed'));
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_money_check"
    CHECK ("amount" > 0);
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_positive_xor_check"
    CHECK (
        ("debit" > 0 AND "credit" = 0) OR ("credit" > 0 AND "debit" = 0)
    );

-- Every supported currency receives its own accounts. Account code alone is not
-- unique: balances must never be added across currencies.
INSERT INTO "accounts" ("code", "name", "type", "currency")
SELECT v."code", v."name", v."type", c."currency"
FROM (VALUES
    ('1000-CASH', 'Cash / bank', 'ASSET'),
    ('1010-STRIPE-CLEARING', 'Stripe clearing', 'ASSET'),
    ('2000-AP', 'Accounts payable', 'LIABILITY'),
    ('5000-EXPENSE', 'Procurement expense', 'EXPENSE'),
    ('1200-INPUT-TAX', 'Input tax', 'ASSET')
) AS v("code", "name", "type")
CROSS JOIN (VALUES ('INR'), ('USD'), ('AED'), ('EUR'), ('GBP'), ('SGD')) AS c("currency")
ON CONFLICT ("code", "currency") DO NOTHING;

-- Positive-XOR lines cannot represent a zero-total document. Fail the whole
-- migration rather than silently creating an empty or unbalanced historical entry.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM "invoices" WHERE "total" <= 0) THEN
        RAISE EXCEPTION 'Cannot backfill zero-total invoices into the positive-line ledger'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
END;
$$;

-- Backfill every pre-existing invoice in one atomic, rerunnable statement. The
-- data-modifying CTE returns newly inserted entries because the main query's
-- snapshot cannot see rows inserted by another CTE in the same statement.
WITH inserted_entries AS (
    INSERT INTO "journal_entries"
        ("source_type", "source_key", "invoice_id", "currency", "memo", "posted_at")
    SELECT
        'invoice_issued', 'invoice_issued:' || i."id", i."id", i."currency",
        'Invoice ' || i."number" || ' issued', i."issue_date"
    FROM "invoices" i
    ON CONFLICT ("source_key") DO NOTHING
    RETURNING "id", "invoice_id"
), entries AS (
    SELECT "id", "invoice_id" FROM inserted_entries
    UNION
    SELECT je."id", je."invoice_id"
    FROM "journal_entries" je
    WHERE je."source_type" = 'invoice_issued'
      AND je."invoice_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM inserted_entries ie WHERE ie."id" = je."id")
)
INSERT INTO "journal_lines"
    ("journal_entry_id", "account_id", "debit", "credit", "currency", "description")
SELECT e."id", a."id", i."subtotal" + i."shipping_amount", 0, i."currency", 'Invoice expense including shipping'
FROM entries e
JOIN "invoices" i ON i."id" = e."invoice_id"
JOIN "accounts" a ON a."code" = '5000-EXPENSE' AND a."currency" = i."currency"
WHERE i."subtotal" + i."shipping_amount" > 0
  AND NOT EXISTS (SELECT 1 FROM "journal_lines" jl WHERE jl."journal_entry_id" = e."id" AND jl."account_id" = a."id")
UNION ALL
SELECT e."id", a."id", i."tax_amount", 0, i."currency", 'Recoverable input tax'
FROM entries e
JOIN "invoices" i ON i."id" = e."invoice_id"
JOIN "accounts" a ON a."code" = '1200-INPUT-TAX' AND a."currency" = i."currency"
WHERE i."tax_amount" > 0
  AND NOT EXISTS (SELECT 1 FROM "journal_lines" jl WHERE jl."journal_entry_id" = e."id" AND jl."account_id" = a."id")
UNION ALL
SELECT e."id", a."id", 0, i."total", i."currency", 'Vendor invoice payable'
FROM entries e
JOIN "invoices" i ON i."id" = e."invoice_id"
JOIN "accounts" a ON a."code" = '2000-AP' AND a."currency" = i."currency"
WHERE i."total" > 0
  AND NOT EXISTS (SELECT 1 FROM "journal_lines" jl WHERE jl."journal_entry_id" = e."id" AND jl."account_id" = a."id");

-- Cross-table currency and relationship checks.
CREATE OR REPLACE FUNCTION "vb_assert_payment_currency"() RETURNS trigger AS $$
DECLARE invoice_currency TEXT;
BEGIN
    SELECT "currency" INTO invoice_currency FROM "invoices" WHERE "id" = NEW."invoice_id";
    IF invoice_currency IS NULL OR NEW."currency" <> invoice_currency THEN
        RAISE EXCEPTION 'payment currency must match its invoice currency'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "payments_currency_match"
BEFORE INSERT OR UPDATE OF "invoice_id", "currency" ON "payments"
FOR EACH ROW EXECUTE FUNCTION "vb_assert_payment_currency"();

CREATE OR REPLACE FUNCTION "vb_assert_refund_consistency"() RETURNS trigger AS $$
DECLARE payment_invoice INTEGER; payment_currency TEXT;
BEGIN
    SELECT "invoice_id", "currency" INTO payment_invoice, payment_currency
    FROM "payments" WHERE "id" = NEW."payment_id";
    IF payment_invoice IS NULL OR NEW."invoice_id" <> payment_invoice OR NEW."currency" <> payment_currency THEN
        RAISE EXCEPTION 'refund invoice and currency must match its payment'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "payment_refunds_consistency"
BEFORE INSERT OR UPDATE OF "payment_id", "invoice_id", "currency" ON "payment_refunds"
FOR EACH ROW EXECUTE FUNCTION "vb_assert_refund_consistency"();

CREATE OR REPLACE FUNCTION "vb_assert_journal_currency"() RETURNS trigger AS $$
DECLARE invoice_currency TEXT; payment_currency TEXT;
BEGIN
    IF NEW."invoice_id" IS NOT NULL THEN
        SELECT "currency" INTO invoice_currency FROM "invoices" WHERE "id" = NEW."invoice_id";
        IF invoice_currency IS NULL OR NEW."currency" <> invoice_currency THEN
            RAISE EXCEPTION 'journal currency must match its invoice currency'
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
    END IF;
    IF NEW."payment_id" IS NOT NULL THEN
        SELECT "currency" INTO payment_currency FROM "payments" WHERE "id" = NEW."payment_id";
        IF payment_currency IS NULL OR NEW."currency" <> payment_currency THEN
            RAISE EXCEPTION 'journal currency must match its payment currency'
                USING ERRCODE = 'integrity_constraint_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "journal_entries_currency_match"
BEFORE INSERT OR UPDATE OF "invoice_id", "payment_id", "currency" ON "journal_entries"
FOR EACH ROW EXECUTE FUNCTION "vb_assert_journal_currency"();

CREATE OR REPLACE FUNCTION "vb_assert_journal_line_currency"() RETURNS trigger AS $$
DECLARE journal_currency TEXT; account_currency TEXT;
BEGIN
    SELECT "currency" INTO journal_currency FROM "journal_entries" WHERE "id" = NEW."journal_entry_id";
    SELECT "currency" INTO account_currency FROM "accounts" WHERE "id" = NEW."account_id";
    IF journal_currency IS NULL OR account_currency IS NULL
       OR NEW."currency" <> journal_currency OR NEW."currency" <> account_currency THEN
        RAISE EXCEPTION 'journal line, journal and account currencies must match'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "journal_lines_currency_match"
BEFORE INSERT OR UPDATE OF "journal_entry_id", "account_id", "currency" ON "journal_lines"
FOR EACH ROW EXECUTE FUNCTION "vb_assert_journal_line_currency"();

-- Balanced-entry validation runs at COMMIT, after all lines have been inserted.
-- The old journal is checked too on UPDATE/DELETE, even though the append-only
-- triggers below reject those operations first.
CREATE OR REPLACE FUNCTION "vb_assert_journal_balanced"(target_journal INTEGER) RETURNS void AS $$
DECLARE line_count INTEGER; total_debit NUMERIC; total_credit NUMERIC;
BEGIN
    PERFORM pg_advisory_xact_lock(target_journal);
    SELECT COUNT(*), COALESCE(SUM("debit"), 0), COALESCE(SUM("credit"), 0)
    INTO line_count, total_debit, total_credit
    FROM "journal_lines" WHERE "journal_entry_id" = target_journal;
    IF line_count < 2 THEN
        RAISE EXCEPTION 'journal entry % must have at least two lines', target_journal
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    IF total_debit <> total_credit THEN
        RAISE EXCEPTION 'journal entry % is unbalanced: debits % credits %',
            target_journal, total_debit, total_credit
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION "vb_validate_journal_line_balance"() RETURNS trigger AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        PERFORM "vb_assert_journal_balanced"(OLD."journal_entry_id");
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        PERFORM "vb_assert_journal_balanced"(NEW."journal_entry_id");
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "journal_lines_balanced_at_commit"
AFTER INSERT OR UPDATE OR DELETE ON "journal_lines"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION "vb_validate_journal_line_balance"();

CREATE OR REPLACE FUNCTION "vb_guard_journal_append_only"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "journal_entries_no_update"
BEFORE UPDATE ON "journal_entries"
FOR EACH ROW EXECUTE FUNCTION "vb_guard_journal_append_only"();
CREATE TRIGGER "journal_entries_no_delete"
BEFORE DELETE ON "journal_entries"
FOR EACH ROW EXECUTE FUNCTION "vb_guard_journal_append_only"();
CREATE TRIGGER "journal_lines_no_update"
BEFORE UPDATE ON "journal_lines"
FOR EACH ROW EXECUTE FUNCTION "vb_guard_journal_append_only"();
CREATE TRIGGER "journal_lines_no_delete"
BEFORE DELETE ON "journal_lines"
FOR EACH ROW EXECUTE FUNCTION "vb_guard_journal_append_only"();
