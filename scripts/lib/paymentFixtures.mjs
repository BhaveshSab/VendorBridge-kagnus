import { Prisma } from "@prisma/client";

let sequence = 0;
const stamp = () => `${Date.now().toString(36)}-${process.pid.toString(36)}-${(sequence += 1).toString(36)}`;
const money = (value) => new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

export function httpClient(base = process.env.APP_URL || "http://127.0.0.1:4200") {
  let cookie = "";
  return async function call(method, route, body, options = {}) {
    const response = await fetch(`${base}/api${route}`, {
      method,
      headers: {
        ...(body !== undefined && !options.raw ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { cookie } : {}),
        ...(options.headers || {}),
      },
      body: body !== undefined ? (options.raw ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(options.timeout || 30_000),
    });
    const setCookies = response.headers.getSetCookie?.() ?? [];
    const session = setCookies.find((value) => value.startsWith("vb_token="));
    if (session) cookie = session.split(";")[0];
    const buffer = Buffer.from(await response.arrayBuffer());
    const text = buffer.toString("utf8");
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, body: json, text, bytes: buffer, headers: response.headers };
  };
}

export async function signIn(email, password, base) {
  const call = httpClient(base);
  const response = await call("POST", "/auth/login", { email, password });
  if (response.status !== 200) throw new Error(`Login failed for ${email}: ${response.status}`);
  return call;
}

export const TEST_ACCOUNTS = {
  admin: ["admin@vendorbridge.dev", "Admin@123"],
  procurement: ["procurement@vendorbridge.dev", "Procure@123"],
  manager: ["manager@vendorbridge.dev", "Manager@123"],
  vendor: ["vendor@vendorbridge.dev", "Vendor@123"],
  otherVendor: ["zenith@vendorbridge.dev", "Vendor@123"],
};

/** Create a real RFQ → quotation → approval → PO chain for payment tests. */
export async function createPurchaseOrderFixture(prisma, options = {}) {
  const currency = options.currency || "INR";
  const unitPrice = money(options.unitPrice ?? 100);
  const quantity = new Prisma.Decimal(options.quantity ?? 1);
  const taxPercent = new Prisma.Decimal(options.taxPercent ?? 10);
  const shippingAmount = money(options.shippingAmount ?? 5);
  const lineTotal = money(unitPrice.mul(quantity));
  const subtotal = lineTotal;
  const taxAmount = money(subtotal.mul(taxPercent).div(100));
  const total = money(subtotal.add(taxAmount).add(shippingAmount));
  const unique = stamp();
  const now = new Date();
  const [requester, approver, vendor] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { email: TEST_ACCOUNTS.procurement[0] } }),
    prisma.user.findUniqueOrThrow({ where: { email: TEST_ACCOUNTS.manager[0] } }),
    prisma.vendor.findUniqueOrThrow({ where: { code: "VND-001" } }),
  ]);

  return prisma.$transaction(async (tx) => {
    const rfq = await tx.rfq.create({
      data: {
        reference: `AP-${unique}`,
        title: `AP payment fixture ${unique}`,
        description: "Disposable payment/ledger verification fixture",
        currency,
        status: "open",
        deadline: new Date(now.getTime() + 86_400_000),
        createdBy: requester.id,
        createdAt: now,
        updatedAt: now,
        items: { create: { position: 1, description: "Professional services", quantity, unit: "unit" } },
      },
      include: { items: true },
    });
    const quotation = await tx.quotation.create({
      data: {
        rfqId: rfq.id,
        vendorId: vendor.id,
        currency,
        deliveryDays: 10,
        taxPercent,
        subtotal,
        taxAmount,
        shippingAmount,
        total,
        revision: 1,
        submittedAt: now,
        updatedAt: now,
        items: { create: { rfqItemId: rfq.items[0].id, unitPrice, lineTotal } },
      },
    });
    await tx.rfq.update({ where: { id: rfq.id }, data: { status: "closed", closedAt: now, updatedAt: now } });
    const approval = await tx.approvalRequest.create({
      data: {
        rfqId: rfq.id,
        quotationId: quotation.id,
        quotationRevision: 1,
        requesterId: requester.id,
        status: "approved",
        requestedAt: now,
        approverId: approver.id,
        decidedAt: now,
        snapshot: { total: total.toFixed(2), currency },
      },
    });
    const purchaseOrder = await tx.purchaseOrder.create({
      data: {
        number: `PO-AP-${unique}`,
        rfqId: rfq.id,
        quotationId: quotation.id,
        approvalRequestId: approval.id,
        vendorId: vendor.id,
        createdBy: requester.id,
        currency,
        taxPercent,
        subtotal,
        taxAmount,
        shippingAmount,
        total,
        status: "issued",
        issuedAt: now,
        createdAt: now,
        updatedAt: now,
        items: {
          create: {
            position: 1,
            description: "Professional services",
            quantity,
            unit: "unit",
            unitPrice,
            lineTotal,
          },
        },
      },
      include: { items: true },
    });
    return { purchaseOrder, rfq, quotation, approval, vendor, totals: { subtotal, taxAmount, shippingAmount, total } };
  });
}

/** Direct insertion deliberately bypasses the route's issue-posting hook. */
export async function createLegacyInvoiceFixture(prisma, options = {}) {
  const fixture = await createPurchaseOrderFixture(prisma, options);
  const { purchaseOrder: po } = fixture;
  const unique = stamp();
  const now = new Date();
  const invoice = await prisma.invoice.create({
    data: {
      number: `INV-LEGACY-${unique}`,
      purchaseOrderId: po.id,
      rfqId: po.rfqId,
      vendorId: po.vendorId,
      createdBy: po.createdBy,
      currency: po.currency,
      taxPercent: po.taxPercent,
      subtotal: po.subtotal,
      taxAmount: po.taxAmount,
      shippingAmount: po.shippingAmount,
      total: po.total,
      status: "issued",
      issueDate: now,
      emailStatus: "not_sent",
      emailAttempts: 0,
      createdAt: now,
      updatedAt: now,
      items: {
        create: po.items.map((line) => ({
          position: line.position,
          description: line.description,
          quantity: line.quantity,
          unit: line.unit,
          unitPrice: line.unitPrice,
          lineTotal: line.lineTotal,
        })),
      },
    },
  });
  return { ...fixture, invoice };
}
