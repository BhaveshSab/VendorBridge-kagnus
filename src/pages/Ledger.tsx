import { AlertTriangle, BookOpenCheck, CheckCircle2, Info, Landmark, Scale } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Page } from "../components/guards";
import { Badge, Button, Card, ErrorState, PageHeader, SkeletonBlock } from "../components/ui";
import { formatDateTime, formatMoney, statusLabel } from "../lib/format";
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

const hasActivity = (row: { debit?: string; credit?: string }) =>
  Number(row.debit ?? 0) !== 0 || Number(row.credit ?? 0) !== 0;

export default function Ledger() {
  const accounts = useApi<LedgerAccountsResponse>("/ledger/accounts");
  const trial = useApi<TrialBalanceResponse>("/ledger/trial-balance");
  const reconciliation = useApi<ReconciliationResponse>("/ledger/reconciliation");
  const journals = useApi<JournalResponse>("/ledger/journals", { pageSize: 30 });
  const [currency, setCurrency] = useState<string | null>(null);
  const loading = accounts.loading || trial.loading || reconciliation.loading || journals.loading;
  const error = accounts.error || trial.error || reconciliation.error || journals.error;

  if (loading) return <div className="page-shell"><SkeletonBlock className="mb-5 h-9 w-72" /><SkeletonBlock className="h-96" /></div>;
  if (error) return <div className="page-shell"><PageHeader eyebrow="Accounting" title="Payments & ledger" /><ErrorState message={error.message} onRetry={() => { accounts.refetch(); trial.refetch(); reconciliation.refetch(); journals.refetch(); }} /></div>;

  const allAccounts = accounts.data?.items ?? [];
  const currencies = [...new Set(allAccounts.map((account) => account.currency))].sort();
  const activeCurrencies = currencies.filter((code) => allAccounts.some((account) => account.currency === code && hasActivity(account)));
  const selectedCurrency = currency ?? activeCurrencies[0] ?? "all";
  const visibleAccounts = allAccounts.filter((account) => selectedCurrency === "all" || account.currency === selectedCurrency);
  const trialCurrencies = trial.data?.currencies ?? [];
  const activeTrial = trialCurrencies.filter(hasActivity);
  const dormantCurrencies = trialCurrencies.filter((row) => !hasActivity(row)).map((row) => row.currency);
  const refetchAll = () => { accounts.refetch(); trial.refetch(); reconciliation.refetch(); journals.refetch(); };

  return (
    <Page>
      <div className="page-shell">
        <PageHeader
          eyebrow="Accounting · derived from immutable journal lines"
          title="Payments & ledger"
          description="Manual bank settlement and buyer Stripe Checkout share one double-entry ledger. Every posting is balanced, locked and reconciled independently."
          actions={<Button variant="ghost" size="sm" onClick={refetchAll}>Refresh balances</Button>}
        />

        {activeTrial.length ? (
          <div className="mb-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {activeTrial.map((row) => (
              <Card key={row.currency} className="p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-blue-100 bg-blue-50 text-brand-600">
                      <Landmark size={15} />
                    </span>
                    <p className="text-[13px] font-bold text-ink">{row.currency} trial balance</p>
                  </div>
                  <Badge status={row.balanced ? "Balanced" : "Out of balance"} />
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2.5">
                  <div className="rounded-lg bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-bold uppercase tracking-[0.06em] text-muted">Total debits</p>
                    <p className="mt-1 text-[15px] font-extrabold tabular-nums text-ink">{formatMoney(row.debit, row.currency)}</p>
                  </div>
                  <div className="rounded-lg bg-slate-50 px-3 py-2">
                    <p className="text-[10px] font-bold uppercase tracking-[0.06em] text-muted">Total credits</p>
                    <p className="mt-1 text-[15px] font-extrabold tabular-nums text-ink">{formatMoney(row.credit, row.currency)}</p>
                  </div>
                </div>
                <p className="mt-3 flex items-center gap-1.5 text-[11px] text-muted">
                  {row.balanced ? <CheckCircle2 size={13} className="shrink-0 text-emerald-600" /> : <AlertTriangle size={13} className="shrink-0 text-rose-600" />}
                  Difference {formatMoney(row.difference, row.currency)} · never netted across currencies
                </p>
              </Card>
            ))}
          </div>
        ) : (
          <Card className="mb-5 flex items-center gap-3 px-4 py-5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-muted"><Info size={15} /></span>
            <p className="text-[12px] text-muted">Trial balances appear after the first invoice or payment is posted.</p>
          </Card>
        )}
        {dormantCurrencies.length ? (
          <p className="mb-5 -mt-2 text-[11px] text-muted">No posted activity yet in {dormantCurrencies.join(", ")}.</p>
        ) : null}

        <Card className="mb-5 overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-line bg-slate-50/60 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-blue-100 bg-blue-50 text-brand-600"><Scale size={15} /></span>
              <div>
                <h2 className="text-[13px] font-bold text-ink">AP &amp; open-item reconciliation</h2>
                <p className="mt-1 text-[11px] text-muted">Outstanding, accounts payable and each original payment rail must agree to the paisa.</p>
              </div>
            </div>
            <Badge status={reconciliation.data?.openItemsAgree ? "Open items agree" : "Variance found"} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-[12px]">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-[0.06em] text-muted">
                <tr>
                  <th className="px-4 py-3">Currency</th>
                  <th className="px-4 py-3 text-right">Invoices</th>
                  <th className="px-4 py-3 text-right">Outstanding</th>
                  <th className="px-4 py-3 text-right">AP ledger</th>
                  <th className="px-4 py-3 text-right">Open-item variance</th>
                  <th className="px-4 py-3">Payment rails</th>
                  <th className="px-4 py-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {(reconciliation.data?.items ?? []).map((row) => (
                  <tr key={row.currency}>
                    <td className="px-4 py-3.5 font-bold text-ink">{row.currency}</td>
                    <td className="px-4 py-3.5 text-right tabular-nums">{row.invoiceCount}</td>
                    <td className="px-4 py-3.5 text-right font-bold tabular-nums text-ink">{formatMoney(row.outstanding, row.currency)}</td>
                    <td className="px-4 py-3.5 text-right tabular-nums">{formatMoney(row.apLedgerBalance, row.currency)}</td>
                    <td className={`px-4 py-3.5 text-right font-mono font-semibold tabular-nums ${row.openItemVariance === "0.00" ? "text-emerald-700" : "text-rose-700"}`}>{row.openItemVariance}</td>
                    <td className="px-4 py-3.5">
                      <ul className="flex flex-wrap gap-1.5">
                        {row.rails.map((rail) => (
                          <li
                            key={rail.accountCode}
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${rail.variance === "0.00" ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-rose-200 bg-rose-50 text-rose-700"}`}
                            title={`${rail.accountCode} · variance ${rail.variance}`}
                          >
                            {rail.variance === "0.00" ? <CheckCircle2 size={11} /> : <AlertTriangle size={11} />}
                            <span className="capitalize">{rail.method}</span>
                            <span className="font-mono text-[10px]">{rail.variance}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td className="px-4 py-3.5"><Badge status={row.reconciled && row.openItemsAgree ? "Reconciled" : "Review"} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {reconciliation.data?.stripe ? (
            <div className="flex items-center gap-2 border-t border-line bg-slate-50/50 px-4 py-3 text-[11px] text-muted">
              <Info size={13} className="shrink-0" />
              <span>Stripe test Checkout: <strong className="text-ink">{reconciliation.data.stripe.enabled ? "enabled" : "disabled"}</strong> · verified events {reconciliation.data.stripe.events.processed} processed, {reconciliation.data.stripe.events.failed} failed, {reconciliation.data.stripe.events.pending} pending (total {reconciliation.data.stripe.events.total}).</span>
            </div>
          ) : null}
        </Card>

        <Card className="mb-5 overflow-hidden">
          <div className="flex flex-col gap-3 border-b border-line bg-slate-50/60 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-2.5">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-blue-100 bg-blue-50 text-brand-600"><BookOpenCheck size={15} /></span>
              <div>
                <h2 className="text-[13px] font-bold text-ink">Derived account balances</h2>
                <p className="mt-1 text-[11px] text-muted">Debit minus credit from journal lines. No stored balance is trusted.</p>
              </div>
            </div>
            <label className="flex items-center gap-2 text-[11px] font-semibold text-muted">
              Currency
              <select className="input input-sm w-auto" value={selectedCurrency} onChange={(event) => setCurrency(event.target.value)} aria-label="Filter accounts by currency">
                {activeCurrencies.length ? <option value="all">All currencies</option> : null}
                {currencies.map((code) => <option key={code} value={code}>{code}</option>)}
              </select>
            </label>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left text-[12px]">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-[0.06em] text-muted">
                <tr>
                  <th className="px-4 py-3">Account</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Currency</th>
                  <th className="px-4 py-3 text-right">Debits</th>
                  <th className="px-4 py-3 text-right">Credits</th>
                  <th className="px-4 py-3 text-right">Derived balance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {visibleAccounts.map((account) => (
                  <tr key={account.id}>
                    <td className="px-4 py-3">
                      <p className="font-mono text-[12px] font-bold text-ink">{account.code}</p>
                      <p className="mt-0.5 text-[11px] text-muted">{account.name}</p>
                    </td>
                    <td className="px-4 py-3"><span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-600">{account.type}</span></td>
                    <td className="px-4 py-3 text-[11px] font-semibold text-muted">{account.currency}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{formatMoney(account.debit, account.currency)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{formatMoney(account.credit, account.currency)}</td>
                    <td className="px-4 py-3 text-right font-bold tabular-nums text-ink">{formatMoney(account.balance, account.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="border-t border-line bg-slate-50/40 px-4 py-2.5 text-[11px] text-muted">
            Showing {visibleAccounts.length} account{visibleAccounts.length === 1 ? "" : "s"}{selectedCurrency === "all" ? " across all currencies" : ` in ${selectedCurrency}`}.
          </div>
        </Card>

        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-slate-50/60 px-4 py-3.5">
            <div>
              <h2 className="text-[13px] font-bold text-ink">Recent immutable journals</h2>
              <p className="mt-1 text-[11px] text-muted">Every entry has balanced lines and a durable source key. Refunds link back to the original settlement.</p>
            </div>
            <span className="rounded-full border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-muted">{journals.data?.total ?? 0} posted</span>
          </div>
          <ul className="divide-y divide-line">
            {(journals.data?.items ?? []).map((entry) => (
              <li key={entry.id} className="px-4 py-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-bold text-ink">{entry.memo}</p>
                    <p className="mt-1 break-all font-mono text-[10px] text-muted">{entry.sourceType} · {entry.sourceKey}{entry.reversalOfId ? ` · reverses #${entry.reversalOfId}` : ""}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <Badge status={statusLabel(entry.sourceType)} />
                    <p className="mt-1.5 text-[10px] text-muted">{formatDateTime(entry.postedAt)}</p>
                  </div>
                </div>
                <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200/80">
                  <table className="w-full min-w-[520px] text-left text-[11px]">
                    <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-muted">
                      <tr>
                        <th className="px-3 py-2">Account</th>
                        <th className="px-3 py-2">Description</th>
                        <th className="px-3 py-2 text-right">Debit</th>
                        <th className="px-3 py-2 text-right">Credit</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {entry.lines.map((line) => (
                        <tr key={line.id}>
                          <td className="px-3 py-2.5">
                            <span className="font-mono font-bold text-ink">{line.accountCode}</span>
                            <span className="ml-1.5 text-muted">{line.accountName}</span>
                          </td>
                          <td className="px-3 py-2.5 text-muted">{line.description ?? "—"}</td>
                          <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-ink">{Number(line.debit) ? formatMoney(line.debit, entry.currency) : "—"}</td>
                          <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-ink">{Number(line.credit) ? formatMoney(line.credit, entry.currency) : "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {entry.invoice ? <Link to={`/invoices/${entry.invoice.id}`} className="mt-2.5 inline-flex text-[11px] font-semibold text-brand-700 hover:underline">Open {entry.invoice.number} →</Link> : null}
              </li>
            ))}
          </ul>
          {!journals.data?.items.length ? <p className="px-4 py-8 text-center text-[12px] text-muted">No journal entries have been posted yet.</p> : null}
        </Card>
      </div>
    </Page>
  );
}
