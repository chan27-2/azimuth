// Costs sidebar: each subscription, then "Whole subscription" and its resource groups. Resource groups come
// from ARM, not Cost Management, so the list is instant; once a subscription's costs have loaded, each group
// shows what it cost over the last 30 days.
import { useSyncExternalStore } from "react";
import { store, stored } from "../../lib/storage";
import { CircleSlash, FolderClosed, Layers, LayoutList } from "lucide-react";
import type { CostBasis, CostRaw, CostSummary, ResourceGroup, Sub } from "../../types";
import { api } from "../../lib/api";
import { useCached, useQuery } from "../../lib/query";
import { Spinner, Tip } from "../../ui/ui";
import { Chevron, Disclosure, Leaf, SubscriptionList, useTreeOpen } from "../../ui/tree";
import { useNav } from "../../shell/nav";
import { money } from "./analyze";

export const scopeKey = (subId: string, rg: string | null | undefined, months: number, basis: CostBasis) => `cost:${subId}|${(rg ?? "").toLowerCase()}|${months}|${basis}`;
// The all-subscriptions page's light read of one subscription (daily cost per resource group).
export const summaryKey = (subId: string, months: number, basis: CostBasis) => `costsum:${subId}|${months}|${basis}`;

// How many months of history to show: 1, 2, 3, 6 or 12 full months plus this one. One setting for every scope.
const MONTH_KEY = "cost.months";
let monthsNow = stored<number>(MONTH_KEY, 3);
const monthListeners = new Set<() => void>();
export function useMonths(): [number, (m: number) => void] {
  const m = useSyncExternalStore((l) => (monthListeners.add(l), () => monthListeners.delete(l)), () => monthsNow);
  return [m, (v) => { monthsNow = v; store(MONTH_KEY, v); monthListeners.forEach((l) => l()); }];
}

// Amortized or actual cost. One setting for every scope; amortized by default, as FinOps reports count it.
const BASIS_KEY = "cost.basis";
let basisNow: CostBasis = stored<CostBasis>(BASIS_KEY, "amortized") === "actual" ? "actual" : "amortized";
const basisListeners = new Set<() => void>();
export function useBasis(): [CostBasis, (b: CostBasis) => void] {
  const b = useSyncExternalStore((l) => (basisListeners.add(l), () => basisListeners.delete(l)), () => basisNow);
  return [b, (v) => { basisNow = v; store(BASIS_KEY, v); basisListeners.forEach((l) => l()); }];
}

export function CostNav() {
  const { subs, place, go } = useNav();
  const [months] = useMonths();
  const [basis] = useBasis();
  return (
    <>
      {subs.length > 1 && (
        <div className="mt-3">
          <Tip content={{ title: "All subscriptions", body: "Every subscription together: the total, which subscription and resource group drives it, where it's heading, and Azure Advisor's savings." }} side="right" block>
            <Leaf icon={<LayoutList />} label="All subscriptions" selected={place.tool === "cost" && !place.sub} onClick={() => go({ tool: "cost", all: true })}
              trailing={<AllAmount key={subs.map((s) => s.id).join()} subs={subs} months={Math.max(3, months)} basis={basis} />} />
          </Tip>
        </div>
      )}
      <SubscriptionList subs={subs}>{(sub) => <SubCosts key={sub.id} sub={sub} />}</SubscriptionList>
    </>
  );
}

// Daily cost per resource group, from whichever read has it: the subscription's own page or the
// all-subscriptions page.
function useGroupCosts(subId: string, months: number, basis: CostBasis) {
  const full = useCached<CostRaw>(scopeKey(subId, null, months, basis));
  const light = useCached<CostSummary>(summaryKey(subId, months, basis));
  if (full) return { currency: full.currency, n: full.days.length, groups: full.items };
  if (light) return { currency: light.currency, n: light.days.length, groups: light.groups };
  return null;
}
const last30Of = (g: { n: number; groups: { key: string; daily: number[] }[] }) => {
  const m = new Map<string, number>();
  for (const it of g.groups) m.set(it.key, it.daily.slice(g.n - 31, g.n - 1).reduce((a, b) => a + b, 0));
  return m;
};

function AllAmount({ subs, months, basis }: { subs: Sub[]; months: number; basis: CostBasis }) {
  // Only once every subscription has been read; a partial total would mislead.
  const parts = subs.map((s) => useCached<CostSummary>(summaryKey(s.id, months, basis))); // eslint-disable-line react-hooks/rules-of-hooks
  if (parts.some((p) => !p)) return null;
  const cur = parts[0]!.currency;
  const total = parts.filter((p) => p!.currency === cur).reduce((a, p) => a + [...last30Of({ n: p!.days.length, groups: p!.groups }).values()].reduce((x, y) => x + y, 0), 0);
  return <Amount n={total} currency={cur} />;
}

function SubCosts({ sub }: { sub: Sub }) {
  const { place, go } = useNav();
  const [open, toggle] = useTreeOpen(`costrg:${sub.id}`);
  const groups = useQuery<ResourceGroup[]>(open ? `costrg:${sub.id}` : null, () => api.cost.resourceGroups(sub.id));
  const [months] = useMonths();
  const [basis] = useBasis();
  const costs = useGroupCosts(sub.id, Math.max(3, months), basis);
  const here = place.tool === "cost" && place.sub?.id === sub.id ? place : null;
  // Last 30 days per group, when the subscription's costs are already loaded.
  const last30 = costs ? last30Of(costs) : new Map<string, number>();
  const sorted = [...(groups.data ?? [])].sort((a, b) => (costs ? (last30.get(b.name.toLowerCase()) ?? 0) - (last30.get(a.name.toLowerCase()) ?? 0) : 0) || a.name.localeCompare(b.name));
  return (
    <div className="mt-4 first:mt-3">
      <button onClick={toggle} aria-expanded={open} className="flex h-6 w-full items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-fg-3 transition-colors duration-150 hover:text-fg-2">
        <Chevron open={open} />
        <span className="truncate">{sub.name}</span>
        <span className="ml-auto tabular">{open && groups.loading ? <Spinner className="size-3" /> : groups.data?.length}</span>
      </button>
      <Disclosure open={open}>
        <div className="mt-0.5 space-y-px">
          <Tip content={{ title: "Whole subscription", body: "Every resource group together: trend, forecast, anomalies and savings across the subscription." }} side="right" block>
            <Leaf icon={<Layers />} label="Whole subscription" selected={!!here && !here.rg} onClick={() => go({ tool: "cost", sub: { id: sub.id, name: sub.name } })}
              trailing={costs ? <Amount n={[...last30.values()].reduce((a, b) => a + b, 0)} currency={costs.currency} /> : undefined} />
          </Tip>
          {groups.errorInfo?.code === "FORBIDDEN" ? (
            <div className="flex h-7 items-center gap-2 pl-2 text-[12px] text-fg-3"><CircleSlash className="size-3.5" />No permission to list resource groups</div>
          ) : groups.error ? (
            <div className="px-2 py-1 text-[12px] text-bad">{groups.error}</div>
          ) : null}
          {sorted.map((g) => {
            const v = last30.get(g.name.toLowerCase());
            return (
              <Leaf key={g.id} icon={<FolderClosed />} label={g.name} muted={costs != null && !v}
                selected={!!here && here.rg?.toLowerCase() === g.name.toLowerCase()}
                onClick={() => go({ tool: "cost", sub: { id: sub.id, name: sub.name }, rg: g.name })}
                trailing={costs ? <Amount n={v ?? 0} currency={costs.currency} /> : undefined}
                title={costs ? `${g.name} · ${money(v ?? 0, costs.currency)} in the last 30 days` : g.name} />
            );
          })}
        </div>
      </Disclosure>
    </div>
  );
}

const Amount = ({ n, currency }: { n: number; currency: string }) => <span className="text-[11px] tabular text-fg-3">{n > 0 ? money(n, currency) : "—"}</span>;
