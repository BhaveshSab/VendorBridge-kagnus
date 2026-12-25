import { AlertTriangle, Building2, CreditCard, RefreshCw, RotateCcw, WalletCards } from "lucide-react";
import { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { api, errorMessage } from "../lib/api";
import { formatDateTime, formatMoney, statusLabel } from "../lib/format";
import type { Invoice, InvoicePaymentsResponse, Payment, Settlement, StripeCheckoutResponse, StripeConfig } from "../lib/types";
import { useApi } from "../lib/useApi";
import { Badge, Button, Card, Field, Input, SkeletonBlock, Textarea } from "./ui";

function newIdempotencyKey(prefix: string) {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}`;
}

function money(value: string | undefined, currency: string) {
  return formatMoney(value ?? "0.00", currency);
}

/** Hide provider request IDs and technical wrappers from user-facing errors. */
function cleanProviderMessage(message: string) {
  return message.replace(/^\[req_[^\]]+\]\s*/i, "").replace(/\s*\(request id:?\s*[^)]+\)\s*$/i, "").trim();
}

export function PaymentPanel({ invoice, onChanged }: { invoice: Invoice; onChanged: () => void }) {
  const { user } = useAuth();
  const toast = useToast();
  const canPay = user?.role === "admin" || user?.role === "procurement";
  const isAdmin = user?.role === "admin";
  const isVendor = user?.role === "vendor";
  const payments = useApi<InvoicePaymentsResponse>(`/invoices/${invoice.id}/payments`);
  const config = useApi<StripeConfig>("/payments/config");
  const [bankAmount, setBankAmount] = useState(invoice.amountOutstanding ?? invoice.total);
  const [stripeAmount, setStripeAmount] = useState(invoice.amountOutstanding ?? invoice.total);
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState("");
  const [refundFor, setRefundFor] = useState<number | null>(null);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");

  const settlement: Settlement = payments.data?.settlement ?? {
    status: invoice.settlementStatus ?? "unpaid",
    currency: invoice.currency,
    total: invoice.total,
    amountSettled: invoice.amountSettled ?? "0.00",
    amountRefunded: invoice.amountRefunded ?? "0.00",
    outstanding: invoice.amountOutstanding ?? invoice.total,
  };
  const outstanding = settlement.outstanding;
  const stripeCurrencySupported = config.data?.currencies.includes(invoice.currency) ?? false;
  const stripeReady = Boolean(config.data?.stripeEnabled && stripeCurrencySupported && outstanding !== "0.00");

  useEffect(() => {
    setBankAmount(outstanding);
    setStripeAmount(outstanding);
  }, [outstanding]);

  async function refresh() {
    payments.refetch();
    onChanged();
  }

  async function recordBank() {
    setBusy("bank");
    try {
      await api.post(`/invoices/${invoice.id}/payments`, { amount: bankAmount, reference, idempotencyKey: newIdempotencyKey("bank") });
      setReference("");
      toast.success("Bank settlement recorded", "The immutable journal and outstanding balance were updated.");
      await refresh();
    } catch (error) {
      toast.error("Bank settlement was not recorded", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function startCheckout() {
    setBusy("stripe");
    try {
      const result = await api.post<StripeCheckoutResponse>(`/invoices/${invoice.id}/payments/stripe-checkout`, {
        amount: stripeAmount,
        idempotencyKey: newIdempotencyKey("checkout"),
      });
      const target = new URL(result.checkoutUrl);
      // Hosted Checkout is the only browser payment path. Never accept a
      // look-alike URL or a client-side ledger confirmation.
      if (target.protocol !== "https:" || !/(^|\.)stripe\.com$/.test(target.hostname)) {
        throw new Error("Stripe returned an invalid Checkout URL. No payment was opened.");
      }
      toast.success("Opening buyer Stripe Checkout", "Test mode · the ledger updates after Stripe's verified webhook.");
      window.location.assign(target.toString());
    } catch (error) {
      toast.error("Stripe Checkout could not be opened", errorMessage(error));
      setBusy("");
    }
  }

  function chooseRefund(payment: Payment) {
    setRefundFor(payment.id);
    setRefundAmount(payment.refundableAmount ?? payment.amount);
    setRefundReason("");
  }

  async function refund(payment: Payment) {
    setBusy(`refund-${payment.id}`);
    try {
      await api.post(`/payments/${payment.id}/refund`, { amount: refundAmount, reason: refundReason, idempotencyKey: newIdempotencyKey("refund") });
      setRefundFor(null);
      toast.success("Refund submitted", payment.method === "stripe" ? "Stripe refunds post after the provider confirms success." : "The original bank rail was reversed in the ledger.");
      await refresh();
    } catch (error) {
      toast.error("Refund was not completed", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  async function reconcile(payment: Payment) {
    setBusy(`reconcile-${payment.id}`);
    try {
      await api.post(`/payments/${payment.id}/reconcile`, {});
      toast.success("Stripe reconciliation finished", "The provider status and ledger were checked on the server.");
      await refresh();
    } catch (error) {
      toast.error("Stripe reconciliation failed", errorMessage(error));
    } finally {
      setBusy("");
    }
  }

  if (payments.loading || config.loading) {
    return <Card className="p-4"><SkeletonBlock className="h-56" /></Card>;
  }

  const summary: [string, string][] = [
    ["Invoice total", settlement.total],
    ["Settled (gross)", settlement.amountSettled],
    ["Refunded", settlement.amountRefunded],
    ["Outstanding", settlement.outstanding],
  ];

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-line bg-slate-50/60 px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-blue-100 bg-blue-50 text-brand-600"><WalletCards size={15} /></span>
            <div>
              <h2 className="text-[13px] font-bold text-ink">Payments &amp; settlement</h2>
              <p className="mt-1 text-[11px] text-muted">Invoice documents and payment state are separate.</p>
            </div>
          </div>
          <Badge status={statusLabel(settlement.status)} />
        </div>
      </div>

      <div className="grid grid-cols-2 gap-px border-b border-line bg-line sm:grid-cols-4">
        {summary.map(([label, value]) => (
          <div key={label} className="bg-white px-4 py-3.5">
            <p className="text-[10px] font-bold uppercase tracking-[0.06em] text-muted">{label}</p>
            <p className={`mt-1 text-[15px] font-extrabold tabular-nums ${label === "Outstanding" && Number(value) > 0 ? "text-brand-700" : "text-ink"}`}>{money(value, settlement.currency)}</p>
          </div>
        ))}
      </div>
      <p className="border-b border-line bg-slate-50/40 px-4 py-2.5 text-[11px] leading-relaxed text-muted">
        Outstanding = total − settled + refunded. Pending Checkout reservations are revalidated under row locks before posting.
      </p>

      {canPay ? (
        <div className="grid gap-4 border-b border-line px-4 py-4 xl:grid-cols-2">
          <div className="flex flex-col rounded-xl border border-slate-200 bg-white p-4">
            <h3 className="flex items-center gap-2 text-[12px] font-bold text-ink"><Building2 size={14} className="text-brand-600" /> Manual bank settlement</h3>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">Record money already paid from the buyer’s bank. It posts to the ledger immediately and idempotently.</p>
            <div className="mt-3.5 grid gap-3 sm:grid-cols-2">
              <Field label="Amount" htmlFor="bank-amount"><Input id="bank-amount" value={bankAmount} onChange={(event) => setBankAmount(event.target.value)} inputMode="decimal" disabled={outstanding === "0.00"} /></Field>
              <Field label="Bank reference (optional)" htmlFor="bank-reference"><Input id="bank-reference" value={reference} onChange={(event) => setReference(event.target.value)} maxLength={120} placeholder="Transfer / UTR reference" /></Field>
            </div>
            <Button className="mt-3.5 self-start" size="sm" loading={busy === "bank"} disabled={outstanding === "0.00"} onClick={recordBank}>Record bank payment</Button>
          </div>

          <div className="flex flex-col rounded-xl border border-indigo-100 bg-indigo-50/30 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="flex items-center gap-2 text-[12px] font-bold text-ink"><CreditCard size={14} className="text-brand-600" /> Buyer Stripe Checkout</h3>
              <span className="rounded-full border border-indigo-200 bg-white px-2 py-0.5 text-[9px] font-bold uppercase tracking-wide text-brand-700">Test mode</span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">Your buyer pays this vendor invoice on Stripe’s hosted page. No Connect account, vendor payout or browser-side ledger update is used.</p>
            {!config.data?.stripeEnabled ? (
              <p className="mt-3.5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800"><AlertTriangle size={13} className="mt-0.5 shrink-0" /> Stripe is disabled because test credentials or the webhook secret are absent. Manual bank AP is still available.</p>
            ) : !stripeCurrencySupported ? (
              <p className="mt-3.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11px] text-amber-800">Stripe Checkout supports USD and INR only; use manual bank settlement for {invoice.currency}.</p>
            ) : (
              <div className="mt-3.5 flex flex-col gap-3 sm:flex-row sm:items-end">
                <Field label="Buyer payment amount" htmlFor="stripe-amount" className="flex-1">
                  <Input id="stripe-amount" value={stripeAmount} onChange={(event) => setStripeAmount(event.target.value)} inputMode="decimal" disabled={outstanding === "0.00"} />
                </Field>
                <Button className="shrink-0" size="sm" loading={busy === "stripe"} disabled={!stripeReady} onClick={startCheckout}>Open buyer Checkout</Button>
              </div>
            )}
            {config.data?.stripeEnabled && stripeCurrencySupported && outstanding === "0.00" ? (
              <p className="mt-3.5 text-[11px] text-emerald-700">This invoice is fully settled. No further Checkout can be opened.</p>
            ) : null}
          </div>
        </div>
      ) : (
        <p className="border-b border-line px-4 py-3 text-[11px] text-muted">{isVendor ? "Your invoice payment history is read-only and excludes internal references and provider credentials." : "Your manager role has read-only access to settlement and ledger information."}</p>
      )}

      <div className="px-4 py-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-[12px] font-bold text-ink">Payment history</h3>
            <p className="mt-0.5 text-[11px] text-muted">{payments.data?.items.length ? `${payments.data.items.length} payment${payments.data.items.length === 1 ? "" : "s"} recorded` : "Bank and Stripe settlements appear here."}</p>
          </div>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={12} />} onClick={() => payments.refetch()}>Refresh</Button>
        </div>
        {payments.error ? <p className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-[11px] text-rose-700">{payments.error.message}</p> : null}
        {!payments.data?.items.length ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-4 py-7 text-center">
            <p className="text-[12px] font-semibold text-ink-soft">No payments yet</p>
            <p className="mt-1 text-[11px] text-muted">No payments have been recorded for this invoice.</p>
          </div>
        ) : (
          <ul className="space-y-3">
            {payments.data.items.map((payment) => {
              const failure = payment.failureMessage ? cleanProviderMessage(payment.failureMessage) : "";
              return (
                <li key={payment.id} className="rounded-xl border border-slate-200 bg-white px-4 py-3.5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-0 items-start gap-3">
                      <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${payment.method === "stripe" ? "bg-indigo-50 text-indigo-600" : "bg-emerald-50 text-emerald-700"}`}>
                        {payment.method === "stripe" ? <CreditCard size={15} /> : <Building2 size={15} />}
                      </span>
                      <div className="min-w-0">
                        <p className="text-[13px] font-bold text-ink">
                          {money(payment.amount, payment.currency)}
                          <span className="ml-1.5 font-medium text-muted">· {payment.method === "stripe" ? "Stripe Checkout" : "Bank transfer"}</span>
                        </p>
                        <p className="mt-0.5 text-[11px] text-muted">
                          {formatDateTime(payment.createdAt)}{!isVendor && payment.reference ? ` · ref ${payment.reference}` : ""} · refunded {money(payment.amountRefunded, payment.currency)}
                        </p>
                      </div>
                    </div>
                    <Badge status={statusLabel(payment.status)} />
                  </div>
                  {!isVendor && failure ? (
                    <p className="mt-2.5 flex items-start gap-1.5 rounded-lg border border-rose-200/70 bg-rose-50 px-2.5 py-2 text-[11px] leading-relaxed text-rose-700">
                      <AlertTriangle size={13} className="mt-0.5 shrink-0" />
                      <span>{failure}</span>
                    </p>
                  ) : null}
                  {payment.refunds.length > 0 ? (
                    <ul className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
                      {payment.refunds.map((refundRow) => (
                        <li key={refundRow.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
                          <span className="inline-flex items-center gap-1.5"><RotateCcw size={11} /> Refund · {formatDateTime(refundRow.createdAt)}{refundRow.reason ? ` · ${refundRow.reason}` : ""}</span>
                          <span className="font-semibold tabular-nums text-ink">{money(refundRow.amount, refundRow.currency)} · {refundRow.status}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {canPay && ["succeeded", "partially_refunded"].includes(payment.status) && payment.refundableAmount !== "0.00" ? (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button variant="ghost" size="sm" icon={<RotateCcw size={12} />} onClick={() => chooseRefund(payment)}>Refund</Button>
                      {isAdmin && payment.method === "stripe" ? <Button variant="ghost" size="sm" loading={busy === `reconcile-${payment.id}`} onClick={() => reconcile(payment)}>Reconcile Stripe</Button> : null}
                    </div>
                  ) : null}
                  {isAdmin && payment.method === "stripe" && !["succeeded", "partially_refunded", "refunded"].includes(payment.status) ? (
                    <Button className="mt-3" variant="ghost" size="sm" loading={busy === `reconcile-${payment.id}`} onClick={() => reconcile(payment)}>Reconcile Stripe status</Button>
                  ) : null}
                  {refundFor === payment.id ? (
                    <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50/60 p-3.5">
                      <p className="text-[11px] font-bold text-amber-900">Refund to the original {payment.method === "stripe" ? "buyer payment rail" : "bank rail"}</p>
                      <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
                        <Field label="Refund amount" htmlFor={`refund-amount-${payment.id}`}><Input id={`refund-amount-${payment.id}`} value={refundAmount} onChange={(event) => setRefundAmount(event.target.value)} inputMode="decimal" /></Field>
                        <Field label="Reason (optional)" htmlFor={`refund-reason-${payment.id}`}><Textarea id={`refund-reason-${payment.id}`} value={refundReason} onChange={(event) => setRefundReason(event.target.value)} maxLength={240} rows={2} /></Field>
                      </div>
                      <div className="mt-3 flex gap-2">
                        <Button size="sm" variant="danger" loading={busy === `refund-${payment.id}`} onClick={() => refund(payment)}>Confirm refund</Button>
                        <Button size="sm" variant="ghost" onClick={() => setRefundFor(null)}>Cancel</Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
