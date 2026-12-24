import { BookOpenCheck, CheckCircle2, AlertTriangle, Scale } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Page } from "../components/guards";
import { Badge, Button, Card, ErrorState, PageHeader, SkeletonBlock } from "../components/ui";
import { formatDateTime, formatMoney } from "../lib/format";
import type { LedgerAccountsResponse, ReconciliationResponse, TrialBalanceResponse } from "../lib/types";
import { useApi } from "../lib/useApi";

interface JournalLine {
  id: number;
  accountCode: string | null;
  accountName: string | null;
  debit: string;
  credit: string;
  description: string | null;
}
interface JournalEntry {
  id: number;
  sourceType: string;
  sourceKey: string;
  invoice: { id: number; number: string } | null;
  currency: string;
  memo: string;
  postedAt: string;
  reversalOfId: number | null;
  lines: JournalLine[];
}
interface JournalResponse { items: JournalEntry[]; total: number }

export default function Ledger() {
  const accounts = useApi<LedgerAccountsResponse>("/ledger/accounts");
  const trial = useApi<TrialBalanceResponse>("/ledger/trial-balance");
  const reconciliation = useApi<ReconciliationResponse>("/ledger/reconciliation");
  const journals = useApi<JournalResponse>("/ledger/journals", { pageSize: 30 });
  const [currency, setCurrency] = useState("all");
  const loading = accounts.loading || trial.loading || reconciliation.loading || journals.loading;
  const error = accounts.error || trial.error || reconciliation.error || journals.error;

  if (loading) return <div className="page-shell"><SkeletonBlock className="mb-5 h-9 w-72" /><SkeletonBlock className="h-96" /></div>;
  if (error) return <div className="page-shell"><PageHeader eyebrow="Accounting" title="Payments & ledger" /><ErrorState message={error.message} onRetry={() => { accounts.refetch(); trial.refetch(); reconciliation.refetch(); journals.refetch(); }} /></div>;

  const currencies = [...new Set((accounts.data?.items ?? []).map((account) => account.currency))].sort();
  const visibleAccounts = (accounts.data?.items ?? []).filter((account) => currency === "all" || account.currency === currency);
  const refetchAll = () => { accounts.refetch(); trial.refetch(); reconciliation.refetch(); journals.refetch(); };

  return (
    <Page>
      <div className="page-shell">
        <PageHeader
          eyebrow="Accounting · derived from immutable journal lines"
          title="Payments & ledger"
          description="Manual bank AP and buyer Stripe Checkout share the same double-entry posting, locking, refund and reconciliation rules."
          actions={<Button variant="ghost" size="sm" onClick={refetchAll}>Refresh balances</Button>}
        />

        <div className="mb-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {(trial.data?.currencies ?? []).map((row) => (
            <Card key={row.currency} className="p-4">
              <div className="flex items-center justify-between gap-2"><p className="text-[12px] font-bold text-ink">{row.currency} trial balance</p><Badge status={row.balanced ? "Balanced" : "Out of balance"} /></div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-[12px]"><div><p className="text-muted">Debits</p><p className="mt-1 font-bold text-ink">{formatMoney(row.debit, row.currency)}</p></div><div><p className="text-muted">Credits</p><p className="mt-1 font-bold text-ink">{formatMoney(row.credit, row.currency)}</p></div></div>
              <p className="mt-3 flex items-center gap-1.5 text-[11px] text-muted">{row.balanced ? <CheckCircle2 size={13} className="text-emerald-600" /> : <AlertTriangle size={13} className="text-rose-600" />} Difference {formatMoney(row.difference, row.currency)} · never netted across currencies</p>
            </Card>
          ))}
        </div>

        <Card className="mb-5 overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-line bg-slate-50/60 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div><h2 className="flex items-center gap-2 text-[13px] font-bold text-ink"><Scale size={15} className="text-brand-600" /> AP & open-item reconciliation</h2><p className="mt-1 text-[11px] text-muted">AP must equal total − settled + refunded; each original payment rail must also agree.</p></div>
            <Badge status={reconciliation.data?.openItemsAgree ? "Open items agree" : "Variance found"} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[960px] text-left text-[11px]">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-[0.06em] text-muted"><tr><th className="px-4 py-3">Currency</th><th className="px-4 py-3">Invoices</th><th className="px-4 py-3">Outstanding</th><th className="px-4 py-3">AP ledger</th><th className="px-4 py-3">Open-item variance</th><th className="px-4 py-3">Payment rails</th><th className="px-4 py-3">Status</th></tr></thead>
              <tbody className="divide-y divide-line">
                {(reconciliation.data?.items ?? []).map((row) => <tr key={row.currency}>
                  <td className="px-4 py-3 font-bold text-ink">{row.currency}</td><td className="px-4 py-3">{row.invoiceCount}</td><td className="px-4 py-3 font-semibold">{formatMoney(row.outstanding, row.currency)}</td><td className="px-4 py-3">{formatMoney(row.apLedgerBalance, row.currency)}</td><td className={`px-4 py-3 font-mono ${row.openItemVariance === "0.00" ? "text-emerald-700" : "text-rose-700"}`}>{row.openItemVariance}</td>
                  <td className="px-4 py-3"><ul className="space-y-1">{row.rails.map((rail) => <li key={rail.accountCode} className="whitespace-nowrap"><span className="font-mono text-[10px]">{rail.method}</span> · variance <span className={rail.variance === "0.00" ? "text-emerald-700" : "text-rose-700"}>{rail.variance}</span></li>)}</ul></td>
                  <td className="px-4 py-3"><Badge status={row.reconciled && row.openItemsAgree ? "Reconciled" : "Review"} /></td>
                </tr>)}
              </tbody>
            </table>
          </div>
          {reconciliation.data?.stripe ? <div className="border-t border-line bg-slate-50/50 px-4 py-3 text-[11px] text-muted">Stripe test Checkout: <strong className="text-ink">{reconciliation.data.stripe.enabled ? "enabled" : "disabled"}</strong> · verified events {reconciliation.data.stripe.events.processed} processed, {reconciliation.data.stripe.events.failed} failed, {reconciliation.data.stripe.events.pending} pending (total {reconciliation.data.stripe.events.total}).</div> : null}
        </Card>

        <Card className="mb-5 overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-line bg-slate-50/60 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"><div><h2 className="flex items-center gap-2 text-[13px] font-bold text-ink"><BookOpenCheck size={15} className="text-brand-600" /> Derived account balances</h2><p className="mt-1 text-[11px] text-muted">Debit minus credit from journal lines; no stored balance is trusted.</p></div><select className="input w-auto" value={currency} onChange={(event) => setCurrency(event.target.value)} aria-label="Filter accounts by currency"><option value="all">All currencies</option>{currencies.map((code) => <option key={code} value={code}>{code}</option>)}</select></div>
          <div className="overflow-x-auto"><table className="w-full min-w-[650px] text-left text-[11px]"><thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-muted"><tr><th className="px-4 py-3">Account</th><th className="px-4 py-3">Type</th><th className="px-4 py-3">Currency</th><th className="px-4 py-3">Debits</th><th className="px-4 py-3">Credits</th><th className="px-4 py-3">Derived balance</th></tr></thead><tbody className="divide-y divide-line">{visibleAccounts.map((account) => <tr key={account.id}><td className="px-4 py-3"><p className="font-mono font-bold text-ink">{account.code}</p><p className="mt-0.5 text-muted">{account.name}</p></td><td className="px-4 py-3">{account.type}</td><td className="px-4 py-3">{account.currency}</td><td className="px-4 py-3">{formatMoney(account.debit, account.currency)}</td><td className="px-4 py-3">{formatMoney(account.credit, account.currency)}</td><td className="px-4 py-3 font-bold text-ink">{formatMoney(account.balance, account.currency)}</td></tr>)}</tbody></table></div>
        </Card>

        <Card className="overflow-hidden">
          <div className="border-b border-line bg-slate-50/60 px-4 py-3.5"><h2 className="text-[13px] font-bold text-ink">Recent immutable journals</h2><p className="mt-1 text-[11px] text-muted">Every entry has balanced lines and a durable source/posting key. Refunds link to the original settlement.</p></div>
          <ul className="divide-y divide-line">
          {(journals.data?.items ?? []).map((entry) => (
            <li key={entry.id} className="px-4 py-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div><p className="text-[12px] font-bold text-ink">{entry.memo}</p><p className="mt-1 font-mono text-[10px] text-muted">{entry.sourceType} · {entry.sourceKey}{entry.reversalOfId ? ` · reverses #${entry.reversalOfId}` : ""}</p></div>
                <div className="text-right"><Badge status={entry.sourceType.replaceAll("_", " ")} /><p className="mt-1 text-[10px] text-muted">{formatDateTime(entry.postedAt)}</p></div>
              </div>
              <div className="mt-3 overflow-x-auto rounded-lg border border-slate-100">
                <table className="w-full min-w-[520px] text-left text-[10px]"><thead className="bg-slate-50 text-muted"><tr><th className="px-3 py-2">Account</th><th className="px-3 py-2">Description</th><th className="px-3 py-2">Debit</th><th className="px-3 py-2">Credit</th></tr></thead><tbody className="divide-y divide-line">{entry.lines.map((line) => <tr key={line.id}><td className="px-3 py-2 font-mono">{line.accountCode}<span className="ml-1 text-muted">{line.accountName}</span></td><td className="px-3 py-2 text-muted">{line.description ?? "—"}</td><td className="px-3 py-2 font-semibold text-ink">{formatMoney(line.debit, entry.currency)}</td><td className="px-3 py-2 font-semibold text-ink">{formatMoney(line.credit, entry.currency)}</td></tr>)}</tbody></table>
              </div>
              {entry.invoice ? <Link to={`/invoices/${entry.invoice.id}`} className="mt-2 inline-flex text-[11px] font-semibold text-brand-700 hover:underline">Open {entry.invoice.number}</Link> : null}
            </li>
          ))}
        </ul>
        {!journals.data?.items.length ? <p className="px-4 py-8 text-center text-[12px] text-muted">No journal entries have been posted yet.</p> : null}
      </Card>
      </div>
    </Page>
  );
}
