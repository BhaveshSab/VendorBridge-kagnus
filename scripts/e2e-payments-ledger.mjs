import { readFile } from "node:fs/promises";
import { Prisma } from "@prisma/client";
import { prisma } from "../server/db.js";
import { postInvoiceIssuedEntry } from "../server/ledger.js";
import { disposableDatabase, resetDisposableDatabase } from "./lib/disposableDb.mjs";
import {
  TEST_ACCOUNTS,
  createLegacyInvoiceFixture,
  createPurchaseOrderFixture,
  httpClient,
  signIn,
} from "./lib/paymentFixtures.mjs";

const results = [];
const createdRfqIds = [];
const createdInvoiceIds = [];
let fatal = null;

function check(name, condition, detail = "") {
  const passed = Boolean(condition);
  results.push({ name, status: passed ? "PASS" : "FAIL", detail: String(detail || "") });
  console.log(`  [${passed ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  return passed;
}

function section(title) {
  console.log(`\n== ${title}`);
}

async function expectStatus(name, response, status, predicate = null) {
  return check(
    name,
    response.status === status && (!predicate || predicate(response.body)),
    `status=${response.status}${response.status === status ? "" : ` body=${response.text.slice(0, 240)}`}`,
  );
}

async function expectDbFailure(name, operation, pattern) {
  let error = null;
  try {
    await operation();
  } catch (caught) {
    error = caught;
  }
  const text = `${error?.code || ""} ${error?.message || error || ""}`;
  check(name, Boolean(error) && pattern.test(text), error ? text.replace(/\s+/g, " ").slice(0, 220) : "operation unexpectedly succeeded");
  return error;
}

async function fixture(options = {}) {
  const row = await createPurchaseOrderFixture(prisma, options);
  createdRfqIds.push(row.rfq.id);
  return row;
}

async function generateInvoice(client, purchaseOrderId) {
  const response = await client("POST", "/invoices", { purchaseOrderId });
  if (response.status !== 201) throw new Error(`Invoice fixture generation failed: ${response.status} ${response.text}`);
  createdInvoiceIds.push(response.body.invoice.id);
  return response.body.invoice;
}

async function main() {
  disposableDatabase();
  await resetDisposableDatabase(prisma);
  const anon = httpClient();
  const procurement = await signIn(...TEST_ACCOUNTS.procurement);
  const manager = await signIn(...TEST_ACCOUNTS.manager);
  const admin = await signIn(...TEST_ACCOUNTS.admin);
  const vendor = await signIn(...TEST_ACCOUNTS.vendor);
  const otherVendor = await signIn(...TEST_ACCOUNTS.otherVendor);

  section("1. Keyless configuration, account seed and historical backfill");
  await expectStatus("keyless Stripe config keeps bank AP available", await vendor("GET", "/payments/config"), 200, (body) =>
    body?.stripeEnabled === false && body?.publishableKey === null,
  );
  check("test runner has no Stripe secret", !process.env.STRIPE_SECRET_KEY);
  await expectStatus("keyless buyer Checkout fails closed without disabling bank AP", await procurement("POST", "/invoices/1/payments/stripe-checkout", { amount: "1.00", idempotencyKey: "keyless-checkout-check" }), 503, (body) => body?.error?.code === "stripe_not_configured");
  const accounts = await prisma.account.findMany();
  check("migration seeds five accounts for each of six currencies", accounts.length === 30, `accounts=${accounts.length}`);
  check(
    "every supported currency has all required account codes",
    ["INR", "USD", "AED", "EUR", "GBP", "SGD"].every((currency) =>
      ["1000-CASH", "1010-STRIPE-CLEARING", "2000-AP", "5000-EXPENSE", "1200-INPUT-TAX"].every((code) =>
        accounts.some((account) => account.currency === currency && account.code === code),
      ),
    ),
  );

  const legacy = await createLegacyInvoiceFixture(prisma);
  createdRfqIds.push(legacy.rfq.id);
  createdInvoiceIds.push(legacy.invoice.id);
  const migration = await readFile(
    new URL("../prisma/migrations/20261218120000_add_ap_double_entry_ledger/migration.sql", import.meta.url),
    "utf8",
  );
  const start = migration.indexOf("WITH inserted_entries AS (");
  const end = migration.indexOf("-- Cross-table currency", start);
  check("migration contains the atomic backfill statement", start >= 0 && end > start);
  const backfillSql = migration.slice(start, end).trim();
  await prisma.$executeRawUnsafe(backfillSql);
  await prisma.$executeRawUnsafe(backfillSql);
  const backfilled = await prisma.journalEntry.findMany({
    where: { invoiceId: legacy.invoice.id, sourceType: "invoice_issued" },
    include: { lines: { include: { account: true } } },
  });
  check("backfill is idempotent and creates exactly one issue journal", backfilled.length === 1);
  check("backfill uses the shared invoice_issued source key", backfilled[0]?.sourceKey === `invoice_issued:${legacy.invoice.id}`);
  const backfillLines = backfilled[0]?.lines || [];
  check(
    "backfill posts expense + input tax debit and AP credit",
    backfillLines.length === 3 &&
      backfillLines.find((line) => line.account.code === "5000-EXPENSE")?.debit.toFixed(2) === "105.00" &&
      backfillLines.find((line) => line.account.code === "1200-INPUT-TAX")?.debit.toFixed(2) === "10.00" &&
      backfillLines.find((line) => line.account.code === "2000-AP")?.credit.toFixed(2) === "115.00",
  );
  const legacyAfter = await prisma.invoice.findUniqueOrThrow({ where: { id: legacy.invoice.id } });
  check(
    "backfill preserves document lifecycle and initializes separate settlement state",
    legacyAfter.status === "issued" && legacyAfter.settlementStatus === "unpaid" && legacyAfter.amountSettled.equals(0),
  );

  section("2. Invoice creation writes the same balanced issue entry");
  const po = await fixture();
  const invoice = await generateInvoice(procurement, po.purchaseOrder.id);
  check("new invoice keeps status=issued and starts unpaid", invoice.status === "issued" && invoice.settlementStatus === "unpaid");
  const issue = await prisma.journalEntry.findUniqueOrThrow({
    where: { sourceKey: `invoice_issued:${invoice.id}` },
    include: { lines: { include: { account: true } } },
  });
  check(
    "invoice creation posts Dr expense/shipping, Dr tax, Cr AP in one transaction",
    issue.lines.length === 3 &&
      issue.lines.reduce((sum, line) => sum.add(line.debit), new Prisma.Decimal(0)).equals(new Prisma.Decimal(115)) &&
      issue.lines.reduce((sum, line) => sum.add(line.credit), new Prisma.Decimal(0)).equals(new Prisma.Decimal(115)),
  );
  const replayPost = await prisma.$transaction((tx) => postInvoiceIssuedEntry(tx, { ...invoice, total: new Prisma.Decimal(invoice.total), subtotal: new Prisma.Decimal(invoice.subtotal), shippingAmount: new Prisma.Decimal(invoice.shippingAmount), taxAmount: new Prisma.Decimal(invoice.taxAmount), issueDate: new Date(invoice.issueDate), createdAt: new Date(invoice.createdAt) }));
  check("shared issue posting is idempotent on retry", replayPost.created === false);

  section("3. Authentication and role boundaries");
  for (const path of ["/ledger/accounts", "/ledger/journals", "/ledger/trial-balance", "/ledger/reconciliation", "/ledger/accounts/1/statement"]) {
    await expectStatus(`anonymous ${path} -> 401`, await anon("GET", path), 401);
    await expectStatus(`vendor ${path} -> 403`, await vendor("GET", path), 403);
    await expectStatus(`manager can read ${path}`, await manager("GET", path), 200);
  }
  await expectStatus("anonymous payment list -> 401", await anon("GET", `/invoices/${invoice.id}/payments`), 401);
  await expectStatus("anonymous bank payment -> 401", await anon("POST", `/invoices/${invoice.id}/payments`, { amount: "1.00" }), 401);
  await expectStatus("anonymous refund -> 401", await anon("POST", "/payments/1/refund", { amount: "1.00" }), 401);
  await expectStatus("anonymous config -> 401", await anon("GET", "/payments/config"), 401);
  await expectStatus("manager cannot pay", await manager("POST", `/invoices/${invoice.id}/payments`, { amount: "1.00", idempotencyKey: "manager-forbidden" }), 403);
  await expectStatus("vendor cannot pay", await vendor("POST", `/invoices/${invoice.id}/payments`, { amount: "1.00", idempotencyKey: "vendor-forbidden" }), 403);
  await expectStatus("admin can read ledger", await admin("GET", "/ledger/accounts"), 200);

  section("4. Decimal validation, idempotent settlement and vendor redaction");
  for (const [index, amount] of ["0", "-1", "NaN", "1.234", "abc", null].entries()) {
    await expectStatus(
      `invalid payment amount ${String(amount)} -> 422`,
      await procurement("POST", `/invoices/${invoice.id}/payments`, { amount, idempotencyKey: `invalid-${index}-${Date.now()}` }),
      422,
    );
  }
  const key = `bank-${Date.now()}-main`;
  const paymentBody = { amount: "40.00", reference: "BANK-1234", idempotencyKey: key };
  const [payA, payB] = await Promise.all([
    procurement("POST", `/invoices/${invoice.id}/payments`, paymentBody),
    procurement("POST", `/invoices/${invoice.id}/payments`, paymentBody),
  ]);
  check("concurrent same-key settlement creates one payment", [payA.status, payB.status].sort().join(",") === "200,201" && payA.body?.payment?.id === payB.body?.payment?.id, `${payA.status}/${payB.status}`);
  const paymentId = payA.body?.payment?.id || payB.body?.payment?.id;
  check("partial settlement recomputes status without changing issued lifecycle", payA.body?.settlement?.status === "partially_paid" && payA.body?.settlement?.outstanding === "75.00");
  check("same-key replay returns the original payment", (await procurement("POST", `/invoices/${invoice.id}/payments`, paymentBody)).status === 200);
  await expectStatus("same key with a different amount conflicts", await procurement("POST", `/invoices/${invoice.id}/payments`, { ...paymentBody, amount: "41.00" }), 409);
  await expectStatus("same key with a different reference conflicts", await procurement("POST", `/invoices/${invoice.id}/payments`, { ...paymentBody, reference: "BANK-9999" }), 409);
  await expectStatus("overpayment returns 422", await procurement("POST", `/invoices/${invoice.id}/payments`, { amount: "75.01", idempotencyKey: `over-${Date.now()}` }), 422, (body) => body?.error?.code === "overpayment");
  check("payment and settlement journal each exist exactly once", (await prisma.payment.count({ where: { invoiceId: invoice.id } })) === 1 && (await prisma.journalEntry.count({ where: { paymentId, sourceType: "bank_settlement" } })) === 1);

  const staffList = await manager("GET", `/invoices/${invoice.id}/payments`);
  const vendorList = await vendor("GET", `/invoices/${invoice.id}/payments`);
  await expectStatus("staff sees full payment detail", staffList, 200, (body) => body?.items?.[0]?.idempotencyKey === key && body?.items?.[0]?.reference === "BANK-1234");
  await expectStatus("vendor sees own sanitized payment detail", vendorList, 200, (body) =>
    body?.items?.[0]?.reference === "••••1234" &&
      body?.items?.[0]?.amount === "40.00" &&
      body?.items?.[0]?.method === "bank" &&
      !Object.hasOwn(body?.items?.[0] || {}, "idempotencyKey") &&
      !Object.hasOwn(body?.items?.[0] || {}, "failureMessage"),
  );
  await expectStatus("another vendor cannot read the invoice payments", await otherVendor("GET", `/invoices/${invoice.id}/payments`), 404);

  section("5. Idempotent partial/full refunds and original-rail linkage");
  const refundKey = `refund-${Date.now()}-partial`;
  const refundBody = { amount: "10.00", reason: "Vendor credit", idempotencyKey: refundKey };
  const [refundA, refundB] = await Promise.all([
    procurement("POST", `/payments/${paymentId}/refund`, refundBody),
    procurement("POST", `/payments/${paymentId}/refund`, refundBody),
  ]);
  check("concurrent same-key refund creates one refund", [refundA.status, refundB.status].sort().join(",") === "200,201", `${refundA.status}/${refundB.status}`);
  const refundId = refundA.body?.refund?.id || refundB.body?.refund?.id;
  check("partial refund recomputes gross settled/refunded and outstanding", refundA.body?.settlement?.amountSettled === "40.00" && refundA.body?.settlement?.amountRefunded === "10.00" && refundA.body?.settlement?.outstanding === "85.00");
  const refundJournal = await prisma.journalEntry.findUniqueOrThrow({
    where: { sourceKey: `refund:${refundId}` },
    include: { lines: { include: { account: true } } },
  });
  const settlementJournal = await prisma.journalEntry.findFirstOrThrow({ where: { paymentId, sourceType: "bank_settlement" } });
  check("refund links reversalOfId to the original settlement", refundJournal.reversalOfId === settlementJournal.id);
  check(
    "refund reverses settlement as Dr original cash rail / Cr AP",
    refundJournal.lines.find((line) => line.account.code === "1000-CASH")?.debit.toFixed(2) === "10.00" &&
      refundJournal.lines.find((line) => line.account.code === "2000-AP")?.credit.toFixed(2) === "10.00",
  );
  await expectStatus("same refund key with a changed reason conflicts", await procurement("POST", `/payments/${paymentId}/refund`, { ...refundBody, reason: "Changed" }), 409);
  const vendorRefunds = await vendor("GET", `/invoices/${invoice.id}/payments`);
  check("vendor refund history is sanitized", vendorRefunds.body?.items?.[0]?.refunds?.[0]?.amount === "10.00" && vendorRefunds.body?.items?.[0]?.refunds?.[0]?.reason === null && !Object.hasOwn(vendorRefunds.body?.items?.[0]?.refunds?.[0] || {}, "idempotencyKey"));
  await expectStatus("over-refund returns 422", await procurement("POST", `/payments/${paymentId}/refund`, { amount: "30.01", idempotencyKey: `over-refund-${Date.now()}` }), 422, (body) => body?.error?.code === "over_refund");
  await expectStatus("manager cannot refund", await manager("POST", `/payments/${paymentId}/refund`, { amount: "1.00", idempotencyKey: "manager-refund-forbidden" }), 403);
  await expectStatus("vendor cannot refund", await vendor("POST", `/payments/${paymentId}/refund`, { amount: "1.00", idempotencyKey: "vendor-refund-forbidden" }), 403);
  const fullRefund = await procurement("POST", `/payments/${paymentId}/refund`, { amount: "30.00", idempotencyKey: `refund-${Date.now()}-full` });
  await expectStatus("remaining refund completes the payment refund", fullRefund, 201, (body) => body?.payment?.status === "refunded" && body?.settlement?.status === "unpaid" && body?.settlement?.outstanding === "115.00");
  check("full refund leaves invoice document status issued", (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).status === "issued");
  check("refund history is idempotent", (await prisma.paymentRefund.count({ where: { paymentId } })) === 2);

  section("6. Row locking prevents concurrent overpayment and paid status is derived");
  const concurrentPo = await fixture();
  const concurrentInvoice = await generateInvoice(procurement, concurrentPo.purchaseOrder.id);
  const [first, second] = await Promise.all([
    procurement("POST", `/invoices/${concurrentInvoice.id}/payments`, { amount: "100.00", idempotencyKey: `race-a-${Date.now()}` }),
    procurement("POST", `/invoices/${concurrentInvoice.id}/payments`, { amount: "100.00", idempotencyKey: `race-b-${Date.now()}` }),
  ]);
  check("two concurrent 100.00 payments cannot overpay a 115.00 invoice", [first.status, second.status].sort().join(",") === "201,422", `${first.status}/${second.status}`);
  const raced = await prisma.invoice.findUniqueOrThrow({ where: { id: concurrentInvoice.id } });
  check("losing racer rolls back completely", raced.amountSettled.equals(100) && (await prisma.payment.count({ where: { invoiceId: concurrentInvoice.id } })) === 1);
  const finalPayment = await procurement("POST", `/invoices/${concurrentInvoice.id}/payments`, { amount: "15.00", idempotencyKey: `final-${Date.now()}` });
  await expectStatus("exact remaining payment marks settlement paid", finalPayment, 201, (body) => body?.settlement?.status === "paid" && body?.settlement?.outstanding === "0.00");
  await expectStatus("paid invoice rejects another 0.01", await procurement("POST", `/invoices/${concurrentInvoice.id}/payments`, { amount: "0.01", idempotencyKey: `paid-over-${Date.now()}` }), 422);

  section("7. Currency isolation and real PostgreSQL trigger enforcement");
  const usdPo = await fixture({ currency: "USD", unitPrice: 0.1, taxPercent: 0, shippingAmount: 0 });
  const usdInvoice = await generateInvoice(procurement, usdPo.purchaseOrder.id);
  await expectStatus("USD decimal payment settles exactly", await procurement("POST", `/invoices/${usdInvoice.id}/payments`, { amount: "0.10", idempotencyKey: `usd-${Date.now()}` }), 201, (body) => body?.settlement?.status === "paid" && body?.settlement?.currency === "USD");
  const trial = await manager("GET", "/ledger/trial-balance");
  await expectStatus("trial balance derives from lines and balances per currency", trial, 200, (body) =>
    body?.derivedFrom === "journal_lines" && body?.balanced === true && body?.currencies?.every((row) => row.balanced && row.difference === "0.00"),
  );
  check("USD totals are never added to INR totals", trial.body?.currencies?.find((row) => row.currency === "USD")?.debit === "0.20" && trial.body?.currencies?.find((row) => row.currency === "INR")?.debit !== "0.10");

  const inrExpense = await prisma.account.findUniqueOrThrow({ where: { code_currency: { code: "5000-EXPENSE", currency: "INR" } } });
  const usdExpense = await prisma.account.findUniqueOrThrow({ where: { code_currency: { code: "5000-EXPENSE", currency: "USD" } } });
  const inrAp = await prisma.account.findUniqueOrThrow({ where: { code_currency: { code: "2000-AP", currency: "INR" } } });
  await expectDbFailure(
    "positive XOR check rejects two positive sides",
    () => prisma.$transaction((tx) => tx.journalLine.create({ data: { journalEntryId: issue.id, accountId: inrExpense.id, debit: 1, credit: 1, currency: "INR" } })),
    /journal_lines_positive_xor_check|23514/i,
  );
  await expectDbFailure(
    "deferred trigger rejects a one-line journal at commit",
    () => prisma.$transaction((tx) => tx.journalEntry.create({ data: { sourceType: "test", sourceKey: `test-one-line-${Date.now()}`, currency: "INR", memo: "invalid", postedAt: new Date(), lines: { create: { accountId: inrExpense.id, debit: 1, credit: 0, currency: "INR" } } } })),
    /at least two lines|23000/i,
  );
  await expectDbFailure(
    "deferred trigger rejects unequal debit/credit sums at commit",
    () => prisma.$transaction((tx) => tx.journalEntry.create({ data: { sourceType: "test", sourceKey: `test-unbalanced-${Date.now()}`, currency: "INR", memo: "invalid", postedAt: new Date(), lines: { create: [{ accountId: inrExpense.id, debit: 2, credit: 0, currency: "INR" }, { accountId: inrAp.id, debit: 0, credit: 1, currency: "INR" }] } } })),
    /unbalanced|23000/i,
  );
  await expectDbFailure(
    "account/journal/line currency mismatch is rejected",
    () => prisma.$transaction((tx) => tx.journalEntry.create({ data: { sourceType: "test", sourceKey: `test-currency-${Date.now()}`, currency: "USD", memo: "invalid", postedAt: new Date(), lines: { create: [{ accountId: inrExpense.id, debit: 1, credit: 0, currency: "USD" }, { accountId: usdExpense.id, debit: 0, credit: 1, currency: "USD" }] } } })),
    /currencies must match|23000/i,
  );
  await expectDbFailure(
    "journal entry UPDATE is append-only blocked",
    () => prisma.$transaction((tx) => tx.journalEntry.update({ where: { id: issue.id }, data: { memo: "tampered" } })),
    /append-only|23000/i,
  );
  await expectDbFailure(
    "journal line DELETE is append-only blocked",
    () => prisma.$transaction((tx) => tx.journalLine.delete({ where: { id: issue.lines[0].id } })),
    /append-only|23001|23000/i,
  );
  await expectDbFailure(
    "invoice with accounting history cannot be deleted",
    () => prisma.$transaction((tx) => tx.invoice.delete({ where: { id: legacy.invoice.id } })),
    /RESTRICT|23001|23503/i,
  );
  check("failed trigger transactions left the original journal unchanged", (await prisma.journalEntry.findUniqueOrThrow({ where: { id: issue.id } })).memo === issue.memo && (await prisma.journalLine.count({ where: { journalEntryId: issue.id } })) === 3);
  const deferrable = await prisma.$queryRaw`SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'journal_lines_balanced_at_commit'`;
  check("balance constraint trigger is deferrable and initially deferred", deferrable[0]?.condeferrable === true && deferrable[0]?.condeferred === true);

  section("8. Ledger filters, reconciliation and account statement");
  const filtered = await manager("GET", `/ledger/journals?currency=INR&invoiceId=${invoice.id}&search=${encodeURIComponent(invoice.number)}&pageSize=100`);
  await expectStatus("journal filters find the invoice history", filtered, 200, (body) => body?.total >= 4 && body?.items?.every((row) => row.currency === "INR" && row.invoiceId === invoice.id));
  const reconciliation = await manager("GET", "/ledger/reconciliation");
  await expectStatus("reconciliation derives AP and both payment rails", reconciliation, 200, (body) =>
    body?.items?.length >= 2 && body?.openItemsAgree === true && body?.reconciled === true && body?.items?.every((row) => row.apVariance === "0.00" && row.openItemVariance === "0.00" && row.openItemsAgree === true && row.reconciled === true && row.rails.every((rail) => rail.reconciled && rail.variance === "0.00")),
  );
  check("reconciliation keeps INR and USD in separate rows", new Set(reconciliation.body?.items?.map((row) => row.currency)).size === reconciliation.body?.items?.length);
  const cash = await prisma.account.findUniqueOrThrow({ where: { code_currency: { code: "1000-CASH", currency: "INR" } } });
  const statement = await manager("GET", `/ledger/accounts/${cash.id}/statement`);
  await expectStatus("account statement includes running line-derived balances", statement, 200, (body) => body?.items?.length >= 3 && body?.account?.currency === "INR" && typeof body?.openingBalance === "string" && typeof body?.closingBalance === "string");
  const accountRead = await manager("GET", "/ledger/accounts");
  const cashOut = accountRead.body?.items?.find((row) => row.id === cash.id);
  check("statement closing balance equals derived account balance", statement.body?.closingBalance === cashOut?.balance, `${statement.body?.closingBalance} vs ${cashOut?.balance}`);
  check("statement account header also uses the all-time derived balance", statement.body?.account?.balance === cashOut?.balance);
  await expectStatus("invalid statement date range -> 422", await manager("GET", `/ledger/accounts/${cash.id}/statement?from=2026-12-31&to=2026-01-01`), 422);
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
    const remainingInvoices = createdInvoiceIds.length
      ? await prisma.invoice.count({ where: { id: { in: createdInvoiceIds } } })
      : 0;
    const remainingRfqs = createdRfqIds.length ? await prisma.rfq.count({ where: { id: { in: createdRfqIds } } }) : 0;
    check("disposable test data is cleaned and demo seed restored", remainingInvoices === 0 && remainingRfqs === 0 && (await prisma.account.count()) === 30);
  } catch (error) {
    check("disposable test data cleanup succeeds", false, error?.message || error);
  }
  await prisma.$disconnect();
}

const passed = results.filter((row) => row.status === "PASS").length;
const failed = results.filter((row) => row.status === "FAIL").length;
console.log(`\n${passed} passed, ${failed} failed`);
if (fatal || failed > 0) process.exitCode = 1;
