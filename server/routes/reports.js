import { Router } from "express";
import { ApiError, requireAuth, requireRole } from "../auth.js";
import {
  EXPORT_TYPES,
  buildCsv,
  buildOverview,
  buildVendorPerformance,
  resolveRange,
} from "../services/reports.js";

const router = Router();

// Spend analytics and exports are internal: vendors only ever see their own
// documents through the PO and invoice endpoints.
router.use(requireAuth, requireRole("admin", "procurement", "manager"));

router.get("/", async (req, res) => {
  const range = resolveRange(req.query);
  const overview = await buildOverview(range);
  const fulfilmentRate = overview.totals.quotes > 0
    ? Math.round((overview.totals.purchaseOrders / overview.totals.quotes) * 1000) / 10
    : null;
  res.json({
    ...overview,
    totalSpend: overview.totals.purchaseOrderValue,
    activeVendors: overview.totals.activeVendors,
    fulfilmentRate,
    tiles: {
      totalSpend: overview.totals.purchaseOrderValue,
      activeVendors: overview.totals.activeVendors,
      purchaseOrders: overview.totals.purchaseOrders,
      invoices: overview.totals.invoices,
      fulfilmentRate,
      currency: overview.currency,
    },
    definitions: {
      totalSpend: "Issued purchase-order value in the detailed currency; other currencies remain separate in currencies[].",
      activeVendors: "Vendor records whose current status is Active.",
      fulfilmentRate: "Issued purchase orders divided by submitted quotations in the selected range, as a percentage; null when there are no quotations.",
      currency: "The dominant purchase-order currency used by tiles and monthly/category series. Values are never added across currencies.",
    },
  });
});

router.get("/overview", async (req, res) => {
  const range = resolveRange(req.query);
  res.json(await buildOverview(range));
});

router.get("/vendors", async (req, res) => {
  const range = resolveRange(req.query);
  res.json(await buildVendorPerformance(range));
});

router.get("/export", async (req, res) => {
  const type = String(req.query.type || "spend");
  if (!EXPORT_TYPES.includes(type)) {
    throw new ApiError(422, "Choose a report to export.", {
      code: "validation_failed",
      fields: { type: `Supported exports: ${EXPORT_TYPES.join(", ")}.` },
    });
  }

  const range = resolveRange(req.query);
  const { filename, csv } = await buildCsv(type, range);

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(csv);
});

export default router;
