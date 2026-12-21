// All subscriptions: what the whole estate costs, which subscription and resource group drives it, where
// it's heading, and Azure Advisor's savings across all of them. Many people can't open Azure's own
// cross-subscription views (they need management group or billing account access), but can read each
// subscription, so Azimuth reads them one by one and adds them up.
//
// Each subscription costs two light queries (daily cost per resource group, and per service for 8 weeks),
// run in parallel across subscriptions because Cost Management's quota is per subscription.
import { useMemo, useRef, useState } from "react";
import { AnimatePresence } from "motion/react";
import { AlertTriangle, ChevronRight, CircleCheck, FolderClosed, Layers, RefreshCw } from "lucide-react";
import type { CostRaw, CostSummary, Sub } from "../../types";
import { api } from "../../lib/api";
import { fetchQuery, useQuery, type QueryError } from "../../lib/query";
import { ago, cn } from "../../lib/util";
import * as G from "../../lib/glossary";
import { Breadcrumbs, Button, Chip, Empty, Header, NoDrag, Select, Spinner, Tabs, Tip } from "../../ui/ui";
import { Th, sortRows, useColumns, type Col } from "../../ui/resize";
import { useNav } from "../../shell/nav";
import { PURCHASES, analyze, envOfSub, money, pctText, shortDate, type Analysis, type Insight, type ItemStat } from "./analyze";
import { CostChart, Legend, Sparkline, colorOf } from "./Chart";
import { summaryKey, useBasis, useMonths } from "./Nav";
import { BasisToggle, DayDetail, ErrorState, InsightRow, Kpi, RecRow, RefreshNote, SectionHead, useCostWait } from "./View";

type Result = { sub: Sub; data?: CostSummary; error?: QueryError };

export function PortfolioView({ day, setDay }: { day?: string; setDay: (d: string | null) => void }) {
  const { subs, go } = useNav();
  const [months, setMonths] = useMonths();
  const [basis] = useBasis();
  const fetchMonths = Math.max(3, months);
  const ids = subs.map((s) => s.id).join(",");
  const [done, setDone] = useState(0);
  const load = (force: boolean) => {
    setDone(0);
    // Each subscription is cached on its own too, so the sidebar can show its total.
    return Promise.all(subs.map((sub) => {
      const p = api.cost.summary({ subId: sub.id, months: fetchMonths, basis, force });
      fetchQuery(summaryKey(sub.id, fetchMonths, basis), () => p, true);
      return p.then((data): Result => ({ sub, data }), (e): Result => ({ sub, error: { message: e?.message ?? String(e), code: e?.code } }))
        .finally(() => setDone((d) => d + 1));
    }));
  };
  const key = `costall:${fetchMonths}:${basis}:${ids}`;
  const q = useQuery<Result[]>(subs.length ? key : null, () => load(false));
  const refresh = () => fetchQuery(key, () => load(true), true);
  const view = useMemo(() => (q.data ? combine(q.data) : null), [q.data]);

  return (
    <div className="flex h-full flex-col">
      <Header>
        <Breadcrumbs items={[{ label: "Costs" }, { label: "All subscriptions", icon: <Layers /> }]} />
        <NoDrag className="ml-auto">
          {q.loading && q.data ? <RefreshNote /> : view?.subs && (
            <Tip content={{ title: G.cost.freshness.title, body: `${G.cost.freshness.body} The oldest of these subscriptions was read from Azure ${ago(view.raw.fetchedAt)}.` }} side="bottom">
              <span className="cursor-help whitespace-nowrap text-[12px] text-fg-3">Data to {shortDate(view.subs.lastComplete)}{view.subs.settling ? "+" : ""} · read {ago(view.raw.fetchedAt)}</span>
            </Tip>
          )}
          <BasisToggle />
          <Tip content={G.cost.months} side="bottom">
            <Select value={months} onChange={setMonths} label="History" options={[1, 2, 3, 6, 12].map((m) => ({ value: m, label: m === 12 ? "1 year" : `${m} month${m === 1 ? "" : "s"}` }))} />
          </Tip>
          <Tip content={{ title: "Read every subscription again", body: "Within 3 minutes of the last read, the same data is kept: Cost Management only updates a few times a day and rate limits repeated queries." }} side="bottom">
            <Button variant="ghost" size="icon" aria-label="Refresh" onClick={refresh} disabled={q.loading}>{q.loading && q.data ? <Spinner /> : <RefreshCw />}</Button>
          </Tip>
        </NoDrag>
      </Header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {!subs.length ? (
          <Empty icon={<Layers />} title="No subscriptions shown">Choose which subscriptions to show from the accounts menu at the bottom of the sidebar.</Empty>
        ) : q.error && !q.data ? (
          <ErrorState code={q.errorInfo?.code} message={q.error} onRetry={refresh} />
        ) : !q.data ? (
          <Loading done={done} total={subs.length} months={fetchMonths} />
        ) : !view?.subs ? (
          <Failed results={q.data} onRetry={refresh} />
        ) : (
          <Report v={view as View} months={months} day={day} setDay={setDay}
            onOpenSub={(sub) => go({ tool: "cost", sub: { id: sub.id, name: sub.name } })}
            onOpenRg={(sub, rg) => go({ tool: "cost", sub: { id: sub.id, name: sub.name }, rg })} />
        )}
      </div>
    </div>
  );
}

function Loading({ done, total, months }: { done: number; total: number; months: number }) {
  const wait = useCostWait();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-[13px] text-fg-3">
      <div className="flex items-center gap-2"><Spinner /> Reading {months} months of daily costs for {total} subscription{total === 1 ? "" : "s"}</div>
      <div className="h-1 w-56 overflow-hidden rounded-full bg-bg-3">
        <div className="h-full rounded-full bg-fg-3 transition-[width] duration-300" style={{ width: `${(done / Math.max(1, total)) * 100}%` }} />
      </div>
      <div className="max-w-sm text-center text-[12px] leading-relaxed">
        {wait ? <span className="text-warn">Cost Management asked Azimuth to wait before its next query. Retrying in {wait}s.</span>
          : `${done} of ${total} done. Two queries per subscription, side by side; results are kept for 30 minutes.`}
      </div>
    </div>
  );
}

function Failed({ results, onRetry }: { results: Result[]; onRetry: () => void }) {
  return (
    <Empty icon={<AlertTriangle />} title="Couldn't read costs for any subscription">
      {results.map((r) => <span key={r.sub.id} className="block">{r.sub.name}: {r.error?.message ?? "no data"}</span>)}
      <Button className="mt-3" onClick={onRetry}><RefreshCw />Try again</Button>
    </Empty>
  );
}

// ─── Combining subscriptions ──────────────────────────────────────────────────
type View = {
  raw: CostRaw; subs: Analysis; rgs: Analysis; results: Result[]; failed: Result[]; subOf: Map<string, Sub>;
  rgSub: Map<string, Sub>; purchasesBySub: Map<string, number[]>;
};

function combine(results: Result[]): Partial<View> & { raw: CostRaw; results: Result[] } {
  const ok = results.filter((r): r is Result & { data: CostSummary } => !!r.data);
  const failed = results.filter((r) => !r.data);
  const warnings: string[] = [];
  // One currency: the one most of the spend is billed in.
  const byCur = new Map<string, number>();
  for (const r of ok) byCur.set(r.data.currency, (byCur.get(r.data.currency) ?? 0) + r.data.groups.reduce((a, g) => a + g.daily.reduce((x, y) => x + y, 0), 0));
  const currency = [...byCur.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "USD";
  const used = ok.filter((r) => r.data.currency === currency);
  for (const r of ok.filter((r) => r.data.currency !== currency)) warnings.push(`${r.sub.name} is billed in ${r.data.currency}, so it's left out of these totals (everything else is in ${currency}).`);
  for (const r of failed) warnings.push(`${r.sub.name} is left out: ${r.error?.message ?? "no data"}`);
  for (const r of used) for (const w of r.data.warnings) warnings.push(`${r.sub.name}: ${w}`);

  // Every subscription is read with the same window, but align by date anyway in case one crossed midnight.
  const base = used.reduce<CostSummary | null>((b, r) => (!b || r.data.days.length > b.days.length ? r.data : b), null);
  const days = base?.days ?? [];
  const index = new Map(days.map((d, i) => [d, i]));
  const align = (src: string[], daily: number[]) => {
    const out = new Array(days.length).fill(0);
    src.forEach((d, i) => { const k = index.get(d); if (k !== undefined) out[k] += daily[i] ?? 0; });
    return out;
  };
  const subItems: CostRaw["items"] = [];
  const purchases = new Array(days.length).fill(0);
  const purchasesBySub = new Map<string, number[]>();
  const rgItems: CostRaw["items"] = [];
  const services = new Map<string, number[]>();
  const subOf = new Map<string, Sub>();
  const rgSub = new Map<string, Sub>();
  const rgNames = new Map<string, string>();
  const advisor: CostRaw["advisor"] = [];
  for (const r of used) {
    subOf.set(r.sub.id, r.sub);
    const total = new Array(days.length).fill(0);
    for (const g of r.data.groups) {
      const d = align(r.data.days, g.daily);
      // Purchases from every subscription become one series, so the analysis can treat them as recurring;
      // each subscription's share is kept for its row in the table.
      if (g.key === PURCHASES) { d.forEach((v, i) => (purchases[i] += v)); purchasesBySub.set(r.sub.id, d); continue; }
      d.forEach((v, i) => (total[i] += v));
      const key = `${r.sub.id}|${g.key}`;
      rgItems.push({ key, daily: d });
      rgSub.set(key, r.sub);
      rgNames.set(key, g.key === "(none)" ? "Outside any resource group" : g.key);
    }
    subItems.push({ key: r.sub.id, daily: total });
    for (const s of r.data.services) {
      const d = align(r.data.days, s.daily);
      const cur = services.get(s.name) ?? new Array(days.length).fill(0);
      d.forEach((v, i) => (cur[i] += v));
      services.set(s.name, cur);
    }
    advisor.push(...r.data.advisor);
  }
  const meterFrom = Math.max(0, ...used.map((r) => days.length - (r.data.days.length - r.data.serviceFrom)));
  const raw: CostRaw = {
    subId: "all", rg: null, months: base?.months ?? 3, currency, today: base?.today ?? "", days,
    items: purchases.some((v) => Math.abs(v) > 0.001) ? [...subItems, { key: PURCHASES, daily: purchases }] : subItems,
    meters: [...services.entries()].map(([name, daily]) => ({ category: name, meter: name, daily })), meterFrom,
    usage: [], inventory: [], advisor, traffic: null, warnings,
    // Subscriptions on the same agreement are billed at the same rate; take the middle one.
    usdRate: used.map((r) => r.data.usdRate).filter((x): x is number => x != null).sort((a, b) => a - b)[Math.floor(used.filter((r) => r.data.usdRate != null).length / 2)] ?? null,
    fetchedAt: used.map((r) => r.data.fetchedAt).sort()[0] ?? new Date().toISOString(),
  };
  if (!used.length) return { raw, results };
  const names = new Map(used.map((r) => [r.sub.id, r.sub.name]));
  const envs = new Map(used.map((r) => [r.sub.id, envOfSub(r.sub.name)]));
  const subs = analyze(raw, { label: "All subscriptions", noun: "subscription", names, envs });
  const rgs = analyze({ ...raw, items: rgItems, advisor: [], meters: [] }, { label: "All subscriptions", noun: "resource group", names: rgNames, envs: new Map([...rgSub].map(([k, s]) => [k, envOfSub(s.name)])) });
  return { raw, subs, rgs, results, failed, subOf, rgSub, purchasesBySub };
}

// ─── The report ───────────────────────────────────────────────────────────────
function Report({ v, months, day, setDay, onOpenSub, onOpenRg }: {
  v: View; months: number; day?: string; setDay: (d: string | null) => void; onOpenSub: (s: Sub) => void; onOpenRg: (s: Sub, rg: string) => void;
}) {
  const a = v.subs;
  const viewFrom = useMemo(() => { const t = new Date(`${a.today}T00:00:00Z`); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - months, 1)).toISOString().slice(0, 10); }, [a.today, months]);
  const [focus, setFocus] = useState<string | null>(null);
  const savingsRef = useRef<HTMLElement>(null);
  const [allRecs, setAllRecs] = useState(false);
  const subsRef = useRef<HTMLElement>(null);
  const m$ = (n: number | null | undefined, o?: { sign?: boolean }) => money(n, a.currency, o);
  const k = a.kpi;
  const vsLast = k.lastMonth ? k.month.mid / k.lastMonth - 1 : null;
  // Advisor's savings per subscription, as the engine counted them (alternatives merged, one currency).
  const advisorBySub = new Map<string, number>();
  const foreign = new Map<string, number>();
  for (const r of a.recs) {
    const id = /\/subscriptions\/([^/]+)/i.exec(r.scopeId ?? r.resources[0]?.id ?? "")?.[1]?.toLowerCase();
    if (r.counted && r.monthly && id) advisorBySub.set(id, (advisorBySub.get(id) ?? 0) + r.monthly);
    if (r.foreign) foreign.set(r.foreign.currency, (foreign.get(r.foreign.currency) ?? 0) + r.foreign.monthly);
  }
  const advisorMonthly = [...advisorBySub.values()].reduce((x, y) => x + y, 0);
  const foreignText = [...foreign].map(([c, n]) => `${money(n, c)}/mo`).join(" + ");
  const withAdvice = [...advisorBySub.values()].filter((x) => x > 0).length;
  const onInsight = (i: Insight) => {
    if (i.focus === "__savings") savingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    else if (i.date) setDay(i.date);
    else if (i.focus) { setFocus(i.focus); subsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }
  };
  // Where each subscription's month is heading: complete days so far plus the last 7 days' rate for the rest.
  const E = a.raw.days.indexOf(a.lastComplete);
  const monthStart = a.today.slice(0, 8) + "01";
  const daysInMonth = new Date(Date.UTC(Number(a.today.slice(0, 4)), Number(a.today.slice(5, 7)), 0)).getUTCDate();
  const [ty, tm] = a.today.split("-").map(Number);
  const prevStart = new Date(Date.UTC(ty, tm - 2, 1)).toISOString().slice(0, 10);
  const todayDom = Number(a.today.slice(8, 10));
  // A subscription's purchases: the last 30 days, and this month's (billed so far, plus last month's that
  // fell later in the month and will come round again).
  const purchasesOf = (subId: string) => {
    const p = v.purchasesBySub.get(subId);
    if (!p) return { p30: 0, month: 0 };
    let p30 = 0, month = 0;
    a.raw.days.forEach((d, i) => {
      if (i > E - 30 && i <= E) p30 += p[i];
      if (d >= monthStart) month += p[i];
      else if (d >= prevStart && Number(d.slice(8, 10)) > todayDom) month += p[i];
    });
    return { p30, month };
  };
  const monthOf = (it: ItemStat) => {
    let sofar = 0, n = 0;
    a.raw.days.forEach((d, i) => { if (d >= monthStart && i <= E) { sofar += it.daily[i] ?? 0; n++; } });
    return sofar + it.avg7 * (daysInMonth - n) + purchasesOf(it.key).month;
  };

  return (
    <div className="space-y-5 p-5">
      {v.raw.warnings.map((w) => (
        <div key={w} className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/5 px-3 py-2 text-[12.5px] text-fg-2"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" />{w}</div>
      ))}

      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line xl:grid-cols-6">
        <Kpi label="Yesterday" tip={G.cost.yesterday} value={m$(k.yesterday)} sub={k.yesterdayState === "complete" ? `${a.items.filter((i) => i.key !== PURCHASES).length} subscriptions` : "still arriving"} />
        <Kpi label="Per day, last 7 days" tip={G.cost.runRate} value={m$(k.runRate)}
          sub={k.runRateChange != null ? `${pctText(k.runRateChange)} vs week before` : undefined} subTone={k.runRateChange != null && k.runRateChange > 0.05 ? "warn" : k.runRateChange != null && k.runRateChange < -0.05 ? "ok" : "muted"} />
        <Kpi label={`${k.monthLabel} so far`} tip={G.cost.mtd} value={m$(k.mtd)}
          sub={k.lastMonthToDate != null && k.lastMonthToDate > 0 ? `${pctText(k.mtdComplete / k.lastMonthToDate - 1)} vs last month` : `${k.mtdDays} days`} />
        <Kpi label={`${k.monthLabel} forecast`} tip={{ title: G.cost.month.title, body: `${G.cost.month.body} Likely between ${m$(k.month.lo)} and ${m$(k.month.hi)}.` }} value={m$(k.month.mid)}
          sub={vsLast != null ? `${pctText(vsLast)} vs ${k.lastMonthLabel}` : `${m$(k.month.lo)} – ${m$(k.month.hi)}`} subTone={vsLast != null && vsLast > 0.1 ? "warn" : vsLast != null && vsLast < -0.05 ? "ok" : "muted"} />
        <Kpi label="A year at this rate" tip={{ title: "A year at this rate", body: "The last 7 days' average daily cost × 365. Useful for budgets and for weighing a saving against the whole." }} value={m$(k.annual)}
          sub={k.trendSignificant && Math.abs(k.trendMonthly) >= 0.02 ? `trend ${pctText(k.trendMonthly)} a month` : "no clear trend"} subTone={k.trendSignificant && k.trendMonthly > 0.05 ? "warn" : k.trendSignificant && k.trendMonthly < -0.02 ? "ok" : "muted"} />
        <button onClick={() => savingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })} className="bg-bg text-left transition-colors duration-150 hover:bg-bg-1">
          <Kpi label="Advisor savings" tip={{ title: "Savings Azure Advisor found", body: "Azure Advisor's cost recommendations across every subscription here, as a monthly amount. Each subscription's own page adds Azimuth's checks (schedules, unused resources, oversized non-production tiers), which usually find more." }}
            value={advisorMonthly > 0 ? `${m$(advisorMonthly)}/mo` : foreignText || "—"} tone={advisorMonthly > 0 ? "ok" : undefined}
            sub={advisorMonthly > 0 && foreignText ? `+ ${foreignText} quoted in ${[...foreign.keys()].join(", ")}` : `${a.recs.length} recommendation${a.recs.length === 1 ? "" : "s"}`} />
        </button>
      </div>

      <section className="rounded-xl border border-line p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Tip content={G.cost.chart}><span className="text-[12px] font-medium text-fg-2">Daily cost by subscription since {new Date(`${viewFrom}T00:00:00Z`).toLocaleDateString(undefined, { month: "long", day: "numeric", timeZone: "UTC" })}, and the next 60 days <span className="font-normal text-fg-3">· click a day to see what changed</span></span></Tip>
          <span className="text-[12px] tabular text-fg-3">{m$(k.next30.mid)} in the next 30 days</span>
        </div>
        <Legend a={a} />
        <div className="mt-2"><CostChart a={a} from={viewFrom} selected={day} onSelect={setDay} /></div>
        <AnimatePresence initial={false}>
          {day && <DayDetail key={day} a={a} date={day} onClose={() => setDay(null)} onFocus={(f) => { setFocus(f); subsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }); }} />}
        </AnimatePresence>
      </section>

      <section ref={subsRef} className="scroll-mt-5 overflow-hidden rounded-xl border border-line">
        <SectionHead title="Subscriptions" hint="Click one for its resource groups, insights and savings" />
        <SubTable a={a} advisorBySub={advisorBySub} focus={focus} monthOf={monthOf} purchasesOf={purchasesOf} onOpen={(key) => { const s = v.subOf.get(key); if (s) onOpenSub(s); }} />
      </section>

      <div className="grid gap-5 lg:grid-cols-[3fr_2fr]">
        <section className="min-w-0 overflow-hidden rounded-xl border border-line">
          <SectionHead title="What's going on" hint="Worked out from the numbers, with the reasoning" tip={G.cost.insights} />
          {a.insights.map((i) => <InsightRow key={i.id} i={i} onClick={i.date || i.focus ? () => onInsight(i) : undefined} />)}
          {!a.insights.length && <div className="px-4 py-6 text-center text-[12.5px] text-fg-3">Nothing unusual: steady costs, no spikes, nothing new.</div>}
        </section>
        <Services a={a} />
      </div>

      <Movers v={v} onOpen={(key) => { const s = v.rgSub.get(key); const it = v.rgs.items.find((i) => i.key === key); if (s && it && !key.endsWith("|(none)")) onOpenRg(s, it.name); }} />

      <section ref={savingsRef} className="scroll-mt-5 overflow-hidden rounded-xl border border-line">
        <SectionHead title="Savings Azure Advisor found" tip={G.cost.savings}
          hint={[advisorMonthly > 0 ? `${m$(advisorMonthly)} a month across ${withAdvice} subscription${withAdvice === 1 ? "" : "s"}` : "", foreignText ? `${foreignText} more quoted in ${[...foreign.keys()].join(", ")}` : ""].filter(Boolean).join(" · ") || undefined} />
        {(allRecs ? a.recs : a.recs.slice(0, 10)).map((r) => <RecRow key={r.id} r={r} currency={a.currency} />)}
        {a.recs.length > 10 && !allRecs && (
          <button onClick={() => setAllRecs(true)} className="w-full border-t border-line/60 px-4 py-2 text-left text-[12px] text-fg-3 hover:bg-bg-2 hover:text-fg-2">Show all {a.recs.length} recommendations</button>
        )}
        {!a.recs.length && (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-[12.5px] text-fg-3"><CircleCheck className="size-4 text-ok" />Azure Advisor has no cost recommendations for these subscriptions.</div>
        )}
        <div className="border-t border-line px-4 py-2.5 text-[12px] leading-relaxed text-fg-3">
          Azimuth's own checks (unused disks and IPs, VMs and clusters running out of hours, oversized non-production tiers, logging settings) need each subscription's resource inventory, so they're on each subscription's page. Open one from the table above.
        </div>
      </section>
    </div>
  );
}

// ─── Subscriptions table ──────────────────────────────────────────────────────
const SUB_COLS: Col[] = [
  { key: "name", label: "Subscription", width: 0, flex: true, min: 220 },
  { key: "total30", label: "Last 30 days", width: 110, align: "right" },
  { key: "avg7", label: "Per day", width: 92, align: "right", title: "Average over the last 7 complete days, without purchases billed as lump sums" },
  { key: "deltaMonthly", label: "Change", width: 130, align: "right", title: "Last 7 days against the 4 weeks before, as a monthly amount" },
  { key: "month", label: "This month", width: 110, align: "right", title: "Complete days so far plus the last 7 days' rate for the rest of the month" },
  { key: "share", label: "Share", width: 150, align: "right" },
  { key: "advisor", label: "Advisor", width: 92, align: "right", title: "Azure Advisor's cost recommendations, per month" },
  { key: "spark", label: "8 weeks", width: 118, sortable: false },
];

function SubTable({ a, advisorBySub, focus, monthOf, purchasesOf, onOpen }: { a: Analysis; advisorBySub: Map<string, number>; purchasesOf: (subId: string) => { p30: number; month: number }; focus: string | null; monthOf: (it: ItemStat) => number; onOpen: (key: string) => void }) {
  const cols = useColumns("cost.subs", SUB_COLS);
  const m$ = (n: number, o?: { sign?: boolean }) => money(n, a.currency, o);
  const color = new Map(a.stackKeys.map((s, k) => [s.key, colorOf(k, a.stackKeys.length)]));
  const leftover = a.stackKeys[a.stackKeys.length - 1];
  if (leftover.name !== "Everything else") { const it = a.items.find((i) => i.name === leftover.name); if (it) color.set(it.key, colorOf(a.stackKeys.length - 1, a.stackKeys.length)); }
  // Purchases are in each subscription's totals and share, but not in its daily rate or trend.
  const base = a.items.filter((it) => it.key !== PURCHASES).map((it) => ({ ...it, total30: it.total30 + purchasesOf(it.key).p30, p30: purchasesOf(it.key).p30 }));
  const all30 = base.reduce((x, r) => x + r.total30, 0);
  const rows = base.map((it) => ({ ...it, share: all30 > 0 ? it.total30 / all30 : 0, month: monthOf(it), advisor: advisorBySub.get(it.key.toLowerCase()) ?? 0 }));
  return (
    <div className="overflow-x-auto">
      <table className="w-full table-fixed text-[12.5px]" style={{ minWidth: cols.total }}>
        <thead className="text-[11px] text-fg-3">
          <tr className="border-b border-line">{SUB_COLS.map((c, i) => <Th key={c.key} col={c} columns={cols} className={i === 0 ? "py-1.5 pl-4 pr-2" : "px-2 py-1.5"} />)}</tr>
        </thead>
        <tbody>
          {sortRows(rows, cols.sort, (it, key) => (it as unknown as Record<string, unknown>)[key]).map((it) => {
            const up = it.deltaMonthly > Math.max(1, 0.05 * it.avgBase * 30);
            const down = it.deltaMonthly < -Math.max(1, 0.05 * it.avgBase * 30);
            return (
              <tr key={it.key} onClick={() => onOpen(it.key)} className={cn("cursor-default border-b border-line/60 last:border-0 hover:bg-bg-2", focus === it.key && "bg-bg-2")}>
                <td className="py-2.5 pl-4 pr-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: color.get(it.key) ?? color.get("__other") }} />
                    <span className="min-w-0 truncate text-fg">{it.name}</span>
                    {it.env !== "unknown" && <Chip className="h-[18px] shrink-0 px-1.5 text-[10.5px] text-fg-3">{it.env === "prod" ? "prod" : "non-prod"}</Chip>}
                    <ChevronRight className="ml-auto size-3.5 shrink-0 text-fg-3" />
                  </div>
                </td>
                <td className="px-2 py-2 text-right tabular text-fg">
                  {it.p30 > 0.5 ? <Tip content={{ title: "Includes purchases", body: `${m$(it.p30)} of it is reservations and other purchases, billed as lump sums once a month.` }}><span className="cursor-help underline decoration-fg-3/40 decoration-dotted underline-offset-4">{m$(it.total30)}</span></Tip> : m$(it.total30)}
                </td>
                <td className="px-2 py-2 text-right tabular text-fg-2">{m$(it.avg7)}</td>
                <td className={cn("px-2 py-2 text-right tabular", up ? "text-warn" : down ? "text-ok" : "text-fg-3")}>
                  {up || down ? <>{m$(it.deltaMonthly, { sign: true })}/mo{it.deltaPct != null && Math.abs(it.deltaPct) < 9.99 ? <span className="ml-1 text-[11px] opacity-80">{pctText(it.deltaPct)}</span> : null}</> : it.avg7 < 0.005 ? "—" : "steady"}
                </td>
                <td className="px-2 py-2 text-right tabular text-fg-2">{m$(it.month)}</td>
                <td className="px-2 py-2">
                  <div className="flex items-center justify-end gap-2">
                    <span className="h-1.5 w-16 overflow-hidden rounded-full bg-bg-3"><span className="block h-full rounded-full bg-fg-3" style={{ width: `${it.share * 100}%` }} /></span>
                    <span className="w-10 text-right tabular text-fg-3">{pctText(it.share, false)}</span>
                  </div>
                </td>
                <td className={cn("px-2 py-2 text-right tabular", it.advisor > 0 ? "text-ok" : "text-fg-3")}>{it.advisor > 0 ? m$(it.advisor) : "—"}</td>
                <td className="px-2 py-1"><Sparkline values={it.spark} color={up ? "#f5a524" : "#a1a1a1"} /></td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-t border-line text-fg-2">
            <td className="py-2 pl-4 pr-2 text-[12px] text-fg-3">Total</td>
            <td className="px-2 py-2 text-right font-medium tabular text-fg">{m$(rows.reduce((x, r) => x + r.total30, 0))}</td>
            <td className="px-2 py-2 text-right tabular">{m$(rows.reduce((x, r) => x + r.avg7, 0))}</td>
            <td className="px-2 py-2 text-right tabular text-fg-3">{m$(rows.reduce((x, r) => x + r.deltaMonthly, 0), { sign: true })}/mo</td>
            <td className="px-2 py-2 text-right tabular">{m$(rows.reduce((x, r) => x + r.month, 0))}</td>
            <td />
            <td className="px-2 py-2 text-right tabular text-ok">{m$(rows.reduce((x, r) => x + r.advisor, 0))}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ─── Where it goes: services across every subscription ────────────────────────
function Services({ a }: { a: Analysis }) {
  // Usage by service, plus purchases (reservations, savings plans, Marketplace) as one line of their own.
  const bought = a.items.find((i) => i.key === PURCHASES);
  const list = [...a.meters, ...(bought && bought.total30 > 0 ? [{ key: PURCHASES, category: "Reservations & purchases", total30: bought.total30, growthMonthly: null }] : [])].sort((x, y) => y.total30 - x.total30);
  const total = list.reduce((x, m) => x + m.total30, 0);
  const top = list.slice(0, 9);
  const rest = list.slice(9);
  const max = Math.max(1e-9, ...top.map((m) => m.total30));
  const m$ = (n: number) => money(n, a.currency);
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-line">
      <SectionHead title="Where it goes" hint="By service, last 30 days" tip={{ title: "Where it goes", body: "Cost per Azure service (meter category) across every subscription, with its growth over the last 8 weeks." }} />
      <div className="space-y-2.5 p-4">
        {top.map((m) => (
          <div key={m.key} className="text-[12.5px]">
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate text-fg-2" title={m.category}>{m.category}</span>
              <span className={cn("text-[11.5px] tabular", (m.growthMonthly ?? 0) > 0.05 ? "text-warn" : (m.growthMonthly ?? 0) < -0.05 ? "text-ok" : "text-fg-3")}>{m.growthMonthly != null && Math.abs(m.growthMonthly) >= 0.02 ? `${pctText(m.growthMonthly)}/mo` : ""}</span>
              <span className="w-20 text-right tabular text-fg">{m$(m.total30)}</span>
              <span className="w-10 text-right text-[11.5px] tabular text-fg-3">{total > 0 ? pctText(m.total30 / total, false) : ""}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-bg-3"><div className="h-full rounded-full bg-[#4a76b8]/85" style={{ width: `${(m.total30 / max) * 100}%` }} /></div>
          </div>
        ))}
        {rest.length > 0 && <div className="pt-1 text-[12px] text-fg-3">{rest.length} more services, {m$(rest.reduce((x, m) => x + m.total30, 0))} together</div>}
        {!list.length && <div className="py-6 text-center text-[12.5px] text-fg-3">No breakdown by service available</div>}
      </div>
    </section>
  );
}

// ─── Resource groups across every subscription ───────────────────────────────
const RG_COLS: Col[] = [
  { key: "name", label: "Resource group", width: 0, flex: true, min: 260 },
  { key: "total30", label: "Last 30 days", width: 110, align: "right" },
  { key: "avg7", label: "Per day", width: 92, align: "right", title: "Average over the last 7 complete days" },
  { key: "deltaMonthly", label: "Change", width: 130, align: "right", title: "Last 7 days against the 4 weeks before, as a monthly amount" },
  { key: "share", label: "Share", width: 70, align: "right" },
  { key: "spark", label: "8 weeks", width: 118, sortable: false },
];
type MoverTab = "top" | "up" | "down" | "new";

function Movers({ v, onOpen }: { v: View; onOpen: (key: string) => void }) {
  const [tab, setTab] = useState<MoverTab>("top");
  const [all, setAll] = useState(false);
  const cols = useColumns("cost.allrgs", RG_COLS);
  const a = v.rgs;
  const m$ = (n: number, o?: { sign?: boolean }) => money(n, a.currency, o);
  const moved = (it: ItemStat) => Math.abs(it.deltaMonthly) > Math.max(1, 0.05 * it.avgBase * 30);
  const lists: Record<MoverTab, ItemStat[]> = {
    top: a.items.filter((i) => i.total30 > 0),
    up: a.items.filter((i) => moved(i) && i.deltaMonthly > 0).sort((x, y) => y.deltaMonthly - x.deltaMonthly),
    down: a.items.filter((i) => moved(i) && i.deltaMonthly < 0).sort((x, y) => x.deltaMonthly - y.deltaMonthly),
    new: a.items.filter((i) => i.isNew && i.total30 > 0).sort((x, y) => y.avg7 - x.avg7),
  };
  const list = tab === "top" ? sortRows(lists.top, cols.sort, (it, key) => (it as unknown as Record<string, unknown>)[key]) : lists[tab];
  const shown = all ? list : list.slice(0, 12);
  const n = (t: MoverTab) => lists[t].length;
  return (
    <section className="overflow-hidden rounded-xl border border-line">
      <SectionHead title="Resource groups in every subscription">
        <Tabs id="cost-allrgs" value={tab} onChange={(t) => { setTab(t); setAll(false); }} items={[
          { value: "top", label: `Biggest` },
          { value: "up", label: <span className="flex items-center gap-1.5">Rising {n("up") > 0 && <span className="tabular text-fg-3">{n("up")}</span>}</span> },
          { value: "down", label: <span className="flex items-center gap-1.5">Falling {n("down") > 0 && <span className="tabular text-fg-3">{n("down")}</span>}</span> },
          { value: "new", label: <span className="flex items-center gap-1.5">New {n("new") > 0 && <span className="tabular text-fg-3">{n("new")}</span>}</span> },
        ]} />
      </SectionHead>
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-[12.5px]" style={{ minWidth: cols.total }}>
          <thead className="text-[11px] text-fg-3">
            <tr className="border-b border-line">{RG_COLS.map((c, i) => <Th key={c.key} col={c} columns={cols} className={i === 0 ? "py-1.5 pl-4 pr-2" : "px-2 py-1.5"} />)}</tr>
          </thead>
          <tbody>
            {shown.map((it) => {
              const up = it.deltaMonthly > Math.max(1, 0.05 * it.avgBase * 30);
              const down = it.deltaMonthly < -Math.max(1, 0.05 * it.avgBase * 30);
              return (
                <tr key={it.key} onClick={() => onOpen(it.key)} className="cursor-default border-b border-line/60 last:border-0 hover:bg-bg-2">
                  <td className="py-2 pl-4 pr-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <FolderClosed className="size-3.5 shrink-0 text-fg-3" />
                      <span className="min-w-0 truncate text-fg" title={it.name}>{it.name}</span>
                      <span className="min-w-0 shrink-[2] truncate text-[11.5px] text-fg-3">{v.rgSub.get(it.key)?.name}</span>
                      {it.isNew && <Tip content={{ title: "New", body: `First billed on ${shortDate(it.firstSeen!)}.` }}><Chip tone="accent" className="h-[18px] shrink-0 px-1.5 text-[10.5px]">new</Chip></Tip>}
                      {it.gone && <Chip className="h-[18px] shrink-0 px-1.5 text-[10.5px] text-fg-3">none lately</Chip>}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right tabular text-fg">{m$(it.total30)}</td>
                  <td className="px-2 py-2 text-right tabular text-fg-2">{m$(it.avg7)}</td>
                  <td className={cn("px-2 py-2 text-right tabular", up ? "text-warn" : down ? "text-ok" : "text-fg-3")}>
                    {up || down ? <>{m$(it.deltaMonthly, { sign: true })}/mo{it.deltaPct != null && Math.abs(it.deltaPct) < 9.99 ? <span className="ml-1 text-[11px] opacity-80">{pctText(it.deltaPct)}</span> : null}</> : it.avg7 < 0.005 ? "—" : "steady"}
                  </td>
                  <td className="px-2 py-2 text-right tabular text-fg-3">{it.share >= 0.001 ? pctText(it.share, false) : "<0.1%"}</td>
                  <td className="px-2 py-1"><Sparkline values={it.spark} color={up ? "#f5a524" : it.gone ? "#525252" : "#a1a1a1"} /></td>
                </tr>
              );
            })}
            {!shown.length && <tr><td colSpan={RG_COLS.length} className="px-4 py-6 text-center text-fg-3">{tab === "new" ? "No resource group started costing in the last 3 weeks" : tab === "up" ? "Nothing is rising noticeably" : tab === "down" ? "Nothing is falling noticeably" : "Nothing billed"}</td></tr>}
          </tbody>
        </table>
      </div>
      {list.length > shown.length && (
        <button onClick={() => setAll(true)} className="w-full border-t border-line px-4 py-2 text-left text-[12px] text-fg-3 hover:bg-bg-2 hover:text-fg-2">
          Show all {list.length.toLocaleString()} resource groups
        </button>
      )}
    </section>
  );
}
