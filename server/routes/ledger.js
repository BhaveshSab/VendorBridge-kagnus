import { Router } from "express";
import { z } from "zod";
import { parse, requireAuth, requireRole } from "../auth.js";
import { prisma } from "../db.js";
import { ACCOUNT } from "../ledger.js";
import { moneyOut, roundMoney, toDecimal } from "../money.js";
import { publicStripeConfig } from "../stripe.js";

const router = Router();
router.use(requireAuth, requireRole("admin", "procurement", "manager"));

const zero = () => toDecimal(0);
const sum = (values) => values.reduce((total, value) => total.add(toDecimal(value || 0)), zero());
const ISO = (value) => (value ? value.toISOString() : null);

function accountOut(account, totals = {}) {
  const debit = roundMoney(totals.debit || 0);
  const credit = roundMoney(totals.credit || 0);
  return {
    id: account.id,
    code: account.code,
    name: account.name,
    type: account.type,
    currency: account.currency,
    debit: moneyOut(debit),
    credit: moneyOut(credit),
    balance: moneyOut(debit.minus(credit)),
  };
}

function journalOut(entry) {
  return {
    id: entry.id,
    sourceType: entry.sourceType,
    sourceKey: entry.sourceKey,
    invoice: entry.invoice ? { id: entry.invoice.id, number: entry.invoice.number } : null,
    invoiceId: entry.invoiceId,
    paymentId: entry.paymentId,
    reversalOfId: entry.reversalOfId,
    currency: entry.currency,
    memo: entry.memo,
    postedAt: ISO(entry.postedAt),
    createdAt: ISO(entry.createdAt),
    lines: (entry.lines || []).map((line) => ({
      id: line.id,
      accountId: line.accountId,
      accountCode: line.account?.code || null,
      accountName: line.account?.name || null,
      debit: moneyOut(line.debit),
      credit: moneyOut(line.credit),
      currency: line.currency,
      description: line.description || null,
    })),
  };
}

const journalInclude = {
  invoice: { select: { id: true, number: true } },
  lines: { orderBy: { id: "asc" }, include: { account: true } },
};

router.get("/accounts", async (_req, res) => {
  const [accounts, totals] = await Promise.all([
    prisma.account.findMany({ orderBy: [{ currency: "asc" }, { code: "asc" }] }),
    prisma.journalLine.groupBy({ by: ["accountId"], _sum: { debit: true, credit: true } }),
  ]);
  const byAccount = new Map(totals.map((row) => [row.accountId, row._sum]));
  res.json({ items: accounts.map((account) => accountOut(account, byAccount.get(account.id))) });
});

const journalQuery = z.object({
  currency: z.string().trim().length(3).optional(),
  accountId: z.coerce.number().int().positive().optional(),
  invoiceId: z.coerce.number().int().positive().optional(),
  sourceType: z.string().trim().max(60).optional(),
  search: z.string().trim().max(120).optional().default(""),
  page: z.coerce.number().int().min(1).max(10000).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
});

router.get("/journals", async (req, res) => {
  const query = parse(journalQuery, req.query);
  const where = {
    ...(query.currency ? { currency: query.currency.toUpperCase() } : {}),
    ...(query.invoiceId ? { invoiceId: query.invoiceId } : {}),
    ...(query.sourceType ? { sourceType: query.sourceType } : {}),
    ...(query.accountId ? { lines: { some: { accountId: query.accountId } } } : {}),
    ...(query.search
      ? {
          OR: [
            { memo: { contains: query.search, mode: "insensitive" } },
            { sourceKey: { contains: query.search, mode: "insensitive" } },
            { invoice: { number: { contains: query.search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.journalEntry.findMany({
      where,
      include: journalInclude,
      orderBy: [{ postedAt: "desc" }, { id: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.journalEntry.count({ where }),
  ]);
  res.json({ items: rows.map(journalOut), total, page: query.page, pageSize: query.pageSize });
});

router.get("/trial-balance", async (_req, res) => {
  const [accounts, totals] = await Promise.all([
    prisma.account.findMany({ orderBy: [{ currency: "asc" }, { code: "asc" }] }),
    prisma.journalLine.groupBy({ by: ["accountId"], _sum: { debit: true, credit: true } }),
  ]);
  const byAccount = new Map(totals.map((row) => [row.accountId, row._sum]));
  const rows = accounts.map((account) => accountOut(account, byAccount.get(account.id)));
  const currencies = [...new Set(rows.map((row) => row.currency))].sort().map((currency) => {
    const own = rows.filter((row) => row.currency === currency);
    const debit = sum(own.map((row) => row.debit));
    const credit = sum(own.map((row) => row.credit));
    return {
      currency,
      debit: moneyOut(debit),
      credit: moneyOut(credit),
      difference: moneyOut(debit.minus(credit)),
      balanced: debit.equals(credit),
    };
  });
  res.json({
    items: rows,
    currencies,
    balanced: currencies.every((row) => row.balanced),
    derivedFrom: "journal_lines",
  });
});

router.get("/reconciliation", async (_req, res) => {
  const [invoiceGroups, apGroups, paymentGroups, accounts, lineGroups, stripeEventGroups] = await Promise.all([
    prisma.invoice.groupBy({
      by: ["currency"],
      _count: { _all: true },
      _sum: { total: true, amountSettled: true, amountRefunded: true },
    }),
    prisma.journalLine.groupBy({
      by: ["currency"],
      where: { account: { code: ACCOUNT.AP } },
      _sum: { debit: true, credit: true },
    }),
    prisma.payment.groupBy({
      by: ["currency", "method"],
      where: { status: { in: ["succeeded", "partially_refunded", "refunded"] } },
      _sum: { amount: true, amountRefunded: true },
    }),
    prisma.account.findMany({ where: { code: { in: [ACCOUNT.CASH, ACCOUNT.STRIPE_CLEARING] } } }),
    prisma.journalLine.groupBy({
      by: ["accountId"],
      where: { account: { code: { in: [ACCOUNT.CASH, ACCOUNT.STRIPE_CLEARING] } } },
      _sum: { debit: true, credit: true },
    }),
    prisma.stripeEvent.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  const apByCurrency = new Map(apGroups.map((row) => [row.currency, row._sum]));
  const lineByAccount = new Map(lineGroups.map((row) => [row.accountId, row._sum]));
  const invoicesByCurrency = new Map(invoiceGroups.map((row) => [row.currency, row]));
  const currencies = [...new Set([...invoiceGroups.map((row) => row.currency), ...apGroups.map((row) => row.currency)])].sort();

  const items = currencies.map((currency) => {
    const invoice = invoicesByCurrency.get(currency);
    const total = toDecimal(invoice?._sum.total || 0);
    const settled = toDecimal(invoice?._sum.amountSettled || 0);
    const refunded = toDecimal(invoice?._sum.amountRefunded || 0);
    const outstanding = roundMoney(total.minus(settled).plus(refunded));
    const ap = apByCurrency.get(currency) || {};
    const apBalance = roundMoney(toDecimal(ap.credit || 0).minus(toDecimal(ap.debit || 0)));
    // Reconcile the actual required posting convention independently from the
    // open-item balance. The latter is exposed separately so a refund convention
    // can never be hidden by a net-zero trial balance.
    const expectedApMovement = roundMoney(total.minus(settled).plus(refunded));
    const openItemVariance = roundMoney(apBalance.minus(outstanding));
    const rails = [ACCOUNT.CASH, ACCOUNT.STRIPE_CLEARING].map((code) => {
      const method = code === ACCOUNT.CASH ? "bank" : "stripe";
      const ownAccounts = accounts.filter((account) => account.code === code && account.currency === currency);
      const actual = ownAccounts.reduce((value, account) => {
        const totals = lineByAccount.get(account.id) || {};
        return value.add(toDecimal(totals.debit || 0)).minus(toDecimal(totals.credit || 0));
      }, zero());
      const payments = paymentGroups.filter((row) => row.currency === currency && row.method === method);
      const paid = sum(payments.map((row) => row._sum.amount));
      const returned = sum(payments.map((row) => row._sum.amountRefunded));
      const expected = returned.minus(paid);
      const variance = roundMoney(actual.minus(expected));
      return {
        accountCode: code,
        method,
        actualBalance: moneyOut(actual),
        expectedBalance: moneyOut(expected),
        variance: moneyOut(variance),
        reconciled: variance.equals(0),
      };
    });
    const apVariance = roundMoney(apBalance.minus(expectedApMovement));
    return {
      currency,
      invoiceCount: invoice?._count?._all || 0,
      invoiceTotal: moneyOut(total),
      amountSettled: moneyOut(settled),
      amountRefunded: moneyOut(refunded),
      outstanding: moneyOut(outstanding),
      apLedgerBalance: moneyOut(apBalance),
      expectedApMovement: moneyOut(expectedApMovement),
      apVariance: moneyOut(apVariance),
      openItemVariance: moneyOut(openItemVariance),
      openItemsAgree: openItemVariance.equals(0),
      rails,
      reconciled: apVariance.equals(0) && openItemVariance.equals(0) && rails.every((rail) => rail.reconciled),
    };
  });
  res.json({
    items,
    reconciled: items.every((row) => row.reconciled),
    openItemsAgree: items.every((row) => row.openItemsAgree),
    stripe: {
      enabled: publicStripeConfig().stripeEnabled,
      events: {
        total: stripeEventGroups.reduce((count, row) => count + row._count._all, 0),
        processed: stripeEventGroups.find((row) => row.status === "processed")?._count._all || 0,
        failed: stripeEventGroups.find((row) => row.status === "failed")?._count._all || 0,
        pending: stripeEventGroups.find((row) => row.status === "processing")?._count._all || 0,
      },
    },
  });
});

const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.").refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}, "Enter a real calendar date.");
const statementQuery = z.object({ from: dateOnly.optional(), to: dateOnly.optional() });

router.get("/accounts/:id/statement", async (req, res) => {
  const accountId = Number(req.params.id);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    res.status(404).json({ error: { message: "Account not found.", code: "not_found" } });
    return;
  }
  const query = parse(statementQuery, req.query);
  if (query.from && query.to && query.from > query.to) {
    res.status(422).json({ error: { message: "The from date must not be after the to date.", code: "validation_failed" } });
    return;
  }
  const account = await prisma.account.findUnique({ where: { id: accountId } });
  if (!account) {
    res.status(404).json({ error: { message: "Account not found.", code: "not_found" } });
    return;
  }
  const from = query.from ? new Date(`${query.from}T00:00:00.000Z`) : null;
  const to = query.to ? new Date(`${query.to}T23:59:59.999Z`) : null;
  const lineWhere = {
    accountId,
    ...(from || to ? { journalEntry: { postedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } } : {}),
  };
  const [lines, openingLines, accountTotals] = await Promise.all([
    prisma.journalLine.findMany({
      where: lineWhere,
      include: { journalEntry: { select: { id: true, sourceType: true, sourceKey: true, memo: true, postedAt: true, invoice: { select: { number: true } } } } },
      orderBy: [{ journalEntry: { postedAt: "asc" } }, { journalEntryId: "asc" }, { id: "asc" }],
    }),
    from
      ? prisma.journalLine.findMany({
          where: { accountId, journalEntry: { postedAt: { lt: from } } },
          select: { debit: true, credit: true },
        })
      : Promise.resolve([]),
    prisma.journalLine.aggregate({ where: { accountId }, _sum: { debit: true, credit: true } }),
  ]);
  let running = openingLines.reduce((value, line) => value.add(line.debit).minus(line.credit), zero());
  const openingBalance = roundMoney(running);
  const items = lines.map((line) => {
    running = running.add(line.debit).minus(line.credit);
    return {
      id: line.id,
      journalEntryId: line.journalEntryId,
      postedAt: ISO(line.journalEntry.postedAt),
      memo: line.journalEntry.memo,
      sourceType: line.journalEntry.sourceType,
      sourceKey: line.journalEntry.sourceKey,
      invoiceNumber: line.journalEntry.invoice?.number || null,
      debit: moneyOut(line.debit),
      credit: moneyOut(line.credit),
      runningBalance: moneyOut(running),
    };
  });
  res.json({
    account: accountOut(account, accountTotals._sum),
    from: query.from || null,
    to: query.to || null,
    openingBalance: moneyOut(openingBalance),
    closingBalance: moneyOut(running),
    items,
  });
});

export default router;
