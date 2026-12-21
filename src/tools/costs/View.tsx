import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import {
  AlertTriangle, ArrowDownToLine, BadgePercent, ChevronRight, CircleCheck, ExternalLink, FolderClosed, Info, Layers, Lock, Moon,
  Receipt, RefreshCw, Settings2, Timer, Trash2, TrendingDown, TrendingUp, X,
} from "lucide-react";
import type { CostRaw, ResourceGroup } from "../../types";
import { api, onCostStatus, openExternal } from "../../lib/api";
import { fetchQuery, peekCache, useQuery } from "../../lib/query";
import { ago, cn } from "../../lib/util";
import * as G from "../../lib/glossary";
import { Breadcrumbs, Button, Chip, CopyButton, Empty, Header, NoDrag, Select, Spinner, Tabs, Tip, type TipContent } from "../../ui/ui";
import { Th, sortRows, useColumns, type Col } from "../../ui/resize";
import { useNav, type Place } from "../../shell/nav";
import { PURCHASES, analyze, dayBreakdown, money, pctText, portalUrl, scenario, shortDate, typeLabel, type Analysis, type Insight, type ItemStat, type Rec } from "./analyze";
import { CostChart, Legend, Sparkline } from "./Chart";
import { scopeKey, useBasis, useMonths } from "./Nav";
import { PortfolioView } from "./Portfolio";

type CostPlace = Extract<Place, { tool: "cost" }>;

export function CostView({ place }: { place: CostPlace }) {
  const { go } = useNav();
  if (!place.sub) return <PortfolioView day={place.day} setDay={(d) => go({ tool: "cost", all: true, day: d ?? undefined })} />;
  return <ScopeView key={`${place.sub.id}|${place.rg ?? ""}`} sub={place.sub} rg={place.rg} day={place.day} />;
}

function ScopeView({ sub, rg, day }: { sub: { id: string; name: string }; rg?: string; day?: string }) {
  const { go } = useNav();
  const [months, setMonths] = useMonths();
  const [basis] = useBasis();
  const fetchMonths = Math.max(3, months); // 1, 2 and 3 months share one read
  const key = scopeKey(sub.id, rg, fetchMonths, basis);
  const q = useQuery<CostRaw>(key, () => api.cost.scope({ subId: sub.id, rg, months: fetchMonths, basis }));
  const a = useMemo(() => (q.data ? analyze(q.data, { subName: sub.name }) : null), [q.data, sub.name]);
  const refresh = () => fetchQuery(key, () => api.cost.scope({ subId: sub.id, rg, months: fetchMonths, basis, force: true }), true);
  const setDay = (d: string | null) => go({ tool: "cost", sub, rg, day: d ?? undefined });

  return (
    <div className="flex h-full flex-col">
      <Header>
        <Breadcrumbs items={[
          { label: "All subscriptions", onClick: () => go({ tool: "cost", all: true }), tip: { title: "All subscriptions", body: "Every subscription together: totals, trends and the biggest resource groups." } },
          rg ? { label: sub.name, icon: <Layers />, onClick: () => go({ tool: "cost", sub }), tip: { title: `${sub.name}`, body: "The whole subscription." } } : { label: sub.name, icon: <Layers /> },
          ...(rg ? [{ label: rg, icon: <FolderClosed /> }] : []),
        ]} />
        {a?.scopeEnv === "nonprod" && <Tip content={G.cost.nonprod}><span className="no-drag inline-flex h-[18px] shrink-0 cursor-help items-center rounded-[4px] border border-line-2 bg-bg-2 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-fg-3">non-prod</span></Tip>}
        <NoDrag className="ml-auto">
          {q.loading && q.data ? (
            <RefreshNote />
          ) : a && (
            <Tip content={{ title: G.cost.freshness.title, body: `${G.cost.freshness.body} Read from Azure ${ago(q.data!.fetchedAt)}; refreshing within 3 minutes of a read keeps the same data.` }} side="bottom">
              <span className="cursor-help whitespace-nowrap text-[12px] text-fg-3">Data to {shortDate(a.lastComplete)}{a.settling ? "+" : ""} · read {ago(q.data!.fetchedAt)}</span>
            </Tip>
          )}
          <BasisToggle />
          <Tip content={G.cost.months} side="bottom">
            <Select value={months} onChange={setMonths} label="History" options={[1, 2, 3, 6, 12].map((m) => ({ value: m, label: m === 12 ? "1 year" : `${m} month${m === 1 ? "" : "s"}` }))} />
          </Tip>
          <Tip content={{ title: "Read Cost Management again", body: "It allows only a few queries per scope every half minute, so a refresh right after a load may have to wait. Within 3 minutes of the last read, the same data is kept." }} side="bottom">
            <Button variant="ghost" size="icon" aria-label="Refresh" onClick={refresh} disabled={q.loading}>{q.loading && q.data ? <Spinner /> : <RefreshCw />}</Button>
          </Tip>
        </NoDrag>
      </Header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {q.error && !q.data ? (
          <ErrorState code={q.errorInfo?.code} message={q.error} onRetry={refresh} />
        ) : !a || !q.data ? (
          <Loading what={rg ?? sub.name} months={months} />
        ) : a.kpi.total90 <= 0 && !a.items.length ? (
          <Empty icon={<Receipt />} title={`No costs since ${shortDate(q.data?.days[0] ?? "")}`}>
            {rg ?? sub.name} hasn't been billed for anything since {shortDate(q.data.days[0])}{q.data.warnings.length ? `. ${q.data.warnings[0]}` : ". Free tiers, credits that cover everything, and brand-new resources all look like this."}
          </Empty>
        ) : (
          <Report a={a} raw={q.data} months={months} day={day} setDay={setDay} onOpenRg={(name) => {
            if (name === "(none)" || name === PURCHASES) return;
            // Cost Management reports group names in lowercase; use the real name when the sidebar has it.
            const real = peekCache<ResourceGroup[]>(`costrg:${sub.id}`)?.find((g) => g.name.toLowerCase() === name)?.name;
            go({ tool: "cost", sub, rg: real ?? name });
          }} />
        )}
      </div>
    </div>
  );
}

// Amortized or actual cost, for every Costs page at once.
export function BasisToggle() {
  const [basis, setBasis] = useBasis();
  return (
    <Tabs id="cost-basis" value={basis} onChange={setBasis} items={(["amortized", "actual"] as const).map((b) => ({
      value: b,
      label: <Tip content={G.cost.basis[b]} side="bottom"><span>{b === "amortized" ? "Amortized" : "Actual"}</span></Tip>,
    }))} />
  );
}

// While Azimuth waits out Cost Management's rate limit, a countdown instead of a silent spinner.
export function useCostWait() {
  const [until, setUntil] = useState<number | null>(null);
  const [, tick] = useState(0);
  useEffect(() => onCostStatus((s) => setUntil(s.waitingUntil)), []);
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [until]);
  return until && until > Date.now() ? Math.ceil((until - Date.now()) / 1000) : null;
}

export function RefreshNote() {
  const wait = useCostWait();
  return (
    <Tip content={{ title: wait ? "Waiting for Cost Management" : "Reading Cost Management", body: wait ? "Cost Management limits how many queries each subscription or resource group may run in a short window, and asked Azimuth to wait before the next one. The current figures stay on screen until the new ones arrive." : "Three cost queries, the resource inventory, Advisor and request counts. The current figures stay on screen until the new ones arrive." }} side="bottom">
      <span className={cn("cursor-help whitespace-nowrap text-[12px] tabular", wait ? "text-warn" : "text-fg-3")}>{wait ? `Rate limited by Azure, retrying in ${wait}s` : "Reading…"}</span>
    </Tip>
  );
}

function Loading({ what, months }: { what: string; months: number }) {
  const wait = useCostWait();
  const [s, setS] = useState(0);
  useEffect(() => { const t = setInterval(() => setS((x) => x + 1), 1000); return () => clearInterval(t); }, []);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-fg-3">
      <div className="flex items-center gap-2"><Spinner /> Reading {Math.max(3, months)} months of daily costs for {what}</div>
      <div className="max-w-sm text-center text-[12px] leading-relaxed">
        {wait ? <span className="text-warn">Cost Management asked Azimuth to wait before its next query. Retrying in {wait}s.</span>
          : s < 6 ? "Cost Management, Resource Graph and Advisor, plus request counts from Application Insights." : "Cost Management is slow and rate limited, so the first load can take 10–60 seconds. Results are kept for 30 minutes."}
      </div>
    </div>
  );
}

export function ErrorState({ code, message, onRetry }: { code?: string; message: string; onRetry: () => void }) {
  const title = code === "FORBIDDEN" ? "No access to costs here" : code === "COST_HIDDEN" ? "Costs are hidden by the billing account" : code === "COST_UNSUPPORTED" ? "No cost data for this kind of subscription" : code === "RATE_LIMITED" ? "Cost Management is rate limiting" : "Couldn't read costs";
  return (
    <Empty icon={code === "FORBIDDEN" || code === "COST_HIDDEN" ? <Lock /> : <AlertTriangle />} title={title}>
      <span className="block">{message}</span>
      <Button className="mt-3" onClick={onRetry}><RefreshCw />Try again</Button>
    </Empty>
  );
}

// ─── The report ───────────────────────────────────────────────────────────────
function Report({ a, raw, months, day, setDay, onOpenRg }: { a: Analysis; raw: CostRaw; months: number; day?: string; setDay: (d: string | null) => void; onOpenRg: (rg: string) => void }) {
  // The chart starts on the 1st of the month `months` back; at least 3 months are always read for the analysis.
  const viewFrom = useMemo(() => { const t = new Date(`${a.today}T00:00:00Z`); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - months, 1)).toISOString().slice(0, 10); }, [a.today, months]);
  const [focus, setFocus] = useState<string | null>(null);
  const savingsRef = useRef<HTMLElement>(null);
  const m$ = (n: number | null | undefined, o?: { sign?: boolean; precise?: boolean }) => money(n, a.currency, o);
  const k = a.kpi;
  const vsLast = k.lastMonth ? k.month.mid / k.lastMonth - 1 : null;
  const onInsight = (i: Insight) => {
    if (i.focus === "__savings") savingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    else if (i.date) setDay(i.date);
    else if (i.focus) setFocus(i.focus);
  };

  return (
    <div className="space-y-5 p-5">
      {raw.warnings.map((w) => (
        <div key={w} className="flex items-start gap-2 rounded-lg border border-warn/25 bg-warn/5 px-3 py-2 text-[12.5px] text-fg-2"><AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warn" />{w}</div>
      ))}

      <div className="grid grid-cols-3 gap-px overflow-hidden rounded-xl border border-line bg-line xl:grid-cols-6">
        <Kpi label="Yesterday" tip={G.cost.yesterday} value={m$(k.yesterday)}
          sub={k.yesterdayState === "complete" ? undefined : "still arriving"} subTone="muted" />
        <Kpi label="Per day, last 7 days" tip={G.cost.runRate} value={m$(k.runRate)}
          sub={k.runRateChange != null ? `${pctText(k.runRateChange)} vs week before` : undefined} subTone={k.runRateChange != null && k.runRateChange > 0.05 ? "warn" : k.runRateChange != null && k.runRateChange < -0.05 ? "ok" : "muted"} />
        <Kpi label={`${k.monthLabel} so far`} tip={G.cost.mtd} value={m$(k.mtd)}
          sub={k.lastMonthToDate != null && k.lastMonthToDate > 0 ? `${pctText(k.mtdComplete / k.lastMonthToDate - 1)} vs last month` : `${k.mtdDays} days`} subTone="muted" />
        <Kpi label={`${k.monthLabel} forecast`} tip={{ title: G.cost.month.title, body: `${G.cost.month.body} Likely between ${m$(k.month.lo)} and ${m$(k.month.hi)}.` }} value={m$(k.month.mid)}
          sub={vsLast != null ? `${pctText(vsLast)} vs ${k.lastMonthLabel}` : `${m$(k.month.lo)} – ${m$(k.month.hi)}`} subTone={vsLast != null && vsLast > 0.1 ? "warn" : vsLast != null && vsLast < -0.05 ? "ok" : "muted"} />
        <Kpi label="Next 30 days" tip={{ title: G.cost.next30.title, body: `${G.cost.next30.body} Likely between ${m$(k.next30.lo)} and ${m$(k.next30.hi)}.` }} value={m$(k.next30.mid)}
          sub={k.trendSignificant && Math.abs(k.trendMonthly) >= 0.02 ? `trend ${pctText(k.trendMonthly)} a month` : "no clear trend"} subTone={k.trendSignificant && k.trendMonthly > 0.05 ? "warn" : k.trendSignificant && k.trendMonthly < -0.02 ? "ok" : "muted"} />
        <button onClick={() => savingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })} className="bg-bg text-left transition-colors duration-150 hover:bg-bg-1">
          <Kpi label="Savings found" tip={G.cost.savings} value={a.savings.possible > 0 ? `${m$(a.savings.likely || a.savings.possible)}/mo` : "—"} tone={a.savings.possible > 0 ? "ok" : undefined}
            sub={a.savings.possible > a.savings.likely * 1.05 && a.savings.likely > 0 ? `up to ${m$(a.savings.possible)}` : `${a.recs.length} suggestion${a.recs.length === 1 ? "" : "s"}`} subTone="muted" />
        </button>
      </div>

      <section className="rounded-xl border border-line p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <Tip content={G.cost.chart}><span className="text-[12px] font-medium text-fg-2">Daily cost since {new Date(`${viewFrom}T00:00:00Z`).toLocaleDateString(undefined, { month: "long", day: "numeric", timeZone: "UTC" })}, and the next 60 days <span className="font-normal text-fg-3">· click a day to see what changed</span></span></Tip>
          <span className="text-[12px] tabular text-fg-3">{m$(k.annual)} a year at this rate</span>
        </div>
        <Legend a={a} />
        <div className="mt-2"><CostChart a={a} from={viewFrom} selected={day} onSelect={setDay} /></div>
        <AnimatePresence initial={false}>
          {day && <DayDetail key={day} a={a} date={day} onClose={() => setDay(null)} onFocus={setFocus} />}
        </AnimatePresence>
      </section>

      <div className="grid gap-5 lg:grid-cols-[3fr_2fr]">
        <section className="min-w-0 overflow-hidden rounded-xl border border-line">
          <SectionHead title="What's going on" hint="Worked out from the numbers, with the reasoning" tip={G.cost.insights} />
          {a.insights.map((i) => <InsightRow key={i.id} i={i} onClick={i.date || i.focus ? () => onInsight(i) : undefined} />)}
          {!a.insights.length && <div className="px-4 py-6 text-center text-[12.5px] text-fg-3">Nothing unusual: steady costs, no spikes, nothing new.</div>}
        </section>
        <Scaling a={a} />
      </div>

      <section ref={savingsRef} className="scroll-mt-5 overflow-hidden rounded-xl border border-line">
        <SectionHead title="Savings" tip={G.cost.savings}
          hint={a.savings.possible > 0
            ? `${m$(a.savings.likely)} a month likely${a.savings.possible > a.savings.likely + 0.5 ? `, up to ${m$(a.savings.possible)}` : ""}${a.savings.quick > 0 ? ` · ${m$(a.savings.quick)} of it is quick and certain` : ""}`
            : a.recs.length ? "Advice without a firm number" : undefined} />
        {a.recs.map((r) => <RecRow key={r.id} r={r} currency={a.currency} />)}
        {!a.recs.length && (
          <div className="flex items-center justify-center gap-2 px-4 py-8 text-[12.5px] text-fg-3"><CircleCheck className="size-4 text-ok" />No waste found: no orphaned disks or IPs, stopped-but-billed VMs, empty plans, or oversized non-production tiers.</div>
        )}
      </section>

      <Breakdown a={a} raw={raw} focus={focus} onFocused={() => setFocus(null)} onOpenRg={onOpenRg} />
    </div>
  );
}

export function SectionHead({ title, hint, tip, children }: { title: string; hint?: string; tip?: TipContent; children?: ReactNode }) {
  return (
    <div className="flex min-h-10 items-center justify-between gap-3 border-b border-line px-4 py-2 text-[12px] font-medium text-fg-2">
      <Tip content={tip ?? null}><span className={tip ? "cursor-help" : undefined}>{title}</span></Tip>
      {children}
      {hint && <span className="truncate text-right font-normal text-fg-3">{hint}</span>}
    </div>
  );
}

export function Kpi({ label, value, sub, tone, subTone = "muted", tip }: { label: string; value: string; sub?: string; tone?: "ok"; subTone?: "muted" | "warn" | "ok"; tip: TipContent }) {
  return (
    <Tip content={tip} block className="h-full bg-bg">
      <div className="w-full px-4 py-3">
        <div className="truncate text-[11.5px] text-fg-3">{label}</div>
        <div className={cn("mt-1 truncate text-[21px] font-semibold tracking-[-0.02em] tabular", tone === "ok" ? "text-ok" : "text-fg")}>{value}</div>
        {sub && <div className={cn("mt-0.5 truncate text-[11.5px] tabular", subTone === "warn" ? "text-warn" : subTone === "ok" ? "text-ok" : "text-fg-3")}>{sub}</div>}
      </div>
    </Tip>
  );
}

// ─── A day, explained ─────────────────────────────────────────────────────────
export function DayDetail({ a, date, onClose, onFocus }: { a: Analysis; date: string; onClose: () => void; onFocus: (key: string) => void }) {
  const d = useMemo(() => dayBreakdown(a, date), [a, date]);
  if (!d) return null;
  const diff = d.total - d.typical;
  const rows = d.rows.slice(0, 8);
  const scale = Math.max(1e-9, ...rows.map((r) => Math.abs(r.delta)));
  return (
    <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
      <div className="mt-4 rounded-lg border border-line bg-bg-1">
        <div className="flex items-center gap-3 border-b border-line px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-fg">
              {new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" })}: {money(d.total, a.currency)}
              <span className={cn("ml-2 text-[12px] font-normal", diff > 0.01 ? "text-warn" : diff < -0.01 ? "text-ok" : "text-fg-3")}>{money(diff, a.currency, { sign: true })} vs usual</span>
            </div>
            <div className="text-[11.5px] text-fg-3">
              {d.state !== "complete" ? "Still arriving, so some of this day's cost isn't in yet. " : ""}Usual = median of the {d.basis}.
            </div>
          </div>
          <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={onClose}><X /></Button>
        </div>
        <div className="divide-y divide-line/60">
          {rows.map((r) => (
            <button key={r.key} onClick={() => onFocus(r.key)} className="grid w-full grid-cols-[minmax(0,1fr)_90px_90px_160px] items-center gap-3 px-4 py-1.5 text-left text-[12.5px] hover:bg-bg-2">
              <span className="truncate text-fg" title={r.name}>{r.name}</span>
              <span className="text-right tabular text-fg-2">{money(r.actual, a.currency)}</span>
              <span className="text-right tabular text-fg-3">{money(r.typical, a.currency)}</span>
              <span className="flex items-center gap-2">
                <span className="relative h-2 flex-1 rounded-sm bg-bg-3">
                  <span className={cn("absolute top-0 h-2 rounded-sm", r.delta >= 0 ? "left-1/2 bg-warn/80" : "right-1/2 bg-ok/80")} style={{ width: `${(Math.abs(r.delta) / scale) * 50}%` }} />
                </span>
                <span className={cn("w-16 text-right tabular", r.delta > 0.005 ? "text-warn" : r.delta < -0.005 ? "text-ok" : "text-fg-3")}>{money(r.delta, a.currency, { sign: true })}</span>
              </span>
            </button>
          ))}
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_90px_90px_160px] gap-3 border-t border-line px-4 py-1.5 text-[11px] text-fg-3">
          <span>{a.isRg ? "Resource" : "Resource group"}</span><span className="text-right">That day</span><span className="text-right">Usual</span><span className="text-right">Difference</span>
        </div>
      </div>
    </motion.div>
  );
}

// ─── Insights ─────────────────────────────────────────────────────────────────
const TONE = {
  bad: { icon: AlertTriangle, cls: "text-bad" },
  warn: { icon: TrendingUp, cls: "text-warn" },
  good: { icon: TrendingDown, cls: "text-ok" },
  info: { icon: Info, cls: "text-fg-3" },
};
export function InsightRow({ i, onClick }: { i: Insight; onClick?: () => void }) {
  const T = TONE[i.tone];
  const Icon = i.id === "new" ? Timer : T.icon;
  const body = (
    <>
      <Icon className={cn("mt-0.5 size-4 shrink-0", T.cls)} />
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-snug text-fg">{i.title}</div>
        <div className="mt-0.5 text-[12.5px] leading-relaxed text-fg-2">{i.body}</div>
      </div>
      {onClick && <ChevronRight className="mt-0.5 size-3.5 shrink-0 text-fg-3" />}
    </>
  );
  const cls = "flex w-full gap-3 border-b border-line/60 px-4 py-3 text-left last:border-0";
  return onClick ? <button onClick={onClick} className={cn(cls, "hover:bg-bg-2")}>{body}</button> : <div className={cls}>{body}</div>;
}

// ─── How it scales ────────────────────────────────────────────────────────────
const STEPS = ["0.5", "1.5", "2", "3", "5", "10"] as const;
function Scaling({ a }: { a: Analysis }) {
  const [step, setStep] = useState<(typeof STEPS)[number]>("2");
  const kx = Number(step);
  const s = scenario(a, kx);
  const now = scenario(a, 1);
  const total = a.mix.fixedDaily + a.mix.usageDaily;
  const fixedShare = total > 0 ? a.mix.fixedDaily / total : 0;
  const e = a.elasticity;
  const drivers = a.meters.filter((m) => m.kind === "usage").sort((x, y) => y.avg7 - x.avg7).slice(0, 4);
  const m$ = (n: number) => money(n, a.currency);
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-line">
      <SectionHead title="How it scales" tip={G.cost.scaling} hint={a.mix.byMeters ? "From each meter's daily shape" : "From each item's daily shape"} />
      <div className="space-y-4 p-4">
        <div>
          <div className="flex h-2.5 overflow-hidden rounded-full bg-bg-3">
            <div className="h-full bg-fg-3" style={{ width: `${fixedShare * 100}%` }} />
            <div className="h-full bg-[#4a76b8]/85" style={{ width: `${(1 - fixedShare) * 100}%`, marginLeft: fixedShare > 0 && fixedShare < 1 ? 2 : 0 }} />
          </div>
          <div className="mt-1.5 flex justify-between text-[12px]">
            <Tip content={G.cost.fixed}><span className="flex cursor-help items-center gap-1.5 text-fg-2"><span className="size-2 rounded-[2px] bg-fg-3" />Fixed capacity {m$(a.mix.fixedDaily)}/day</span></Tip>
            <Tip content={G.cost.usage}><span className="flex cursor-help items-center gap-1.5 text-fg-2"><span className="size-2 rounded-[2px] bg-[#4a76b8]/85" />Follows usage {m$(a.mix.usageDaily)}/day</span></Tip>
          </div>
        </div>

        <div className="rounded-lg border border-line bg-bg-1 p-3">
          <div className="flex items-center justify-between text-[12px]">
            <span className="text-fg-2">If traffic were this many times today's</span>
            {e?.strong && <span className="tabular text-fg-3">{compactReq(e.reqPerDay * kx)} requests/day</span>}
          </div>
          <div className="mt-2"><Tabs id="cost-scale" value={step} onChange={setStep} items={STEPS.map((v) => ({ value: v, label: `${v}×` }))} /></div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-[20px] font-semibold tracking-[-0.02em] tabular text-fg">{m$(s.low * 30.4)}</span>
            <span className="text-[12px] text-fg-3">a month · {m$(s.low)}/day · {pctText(now.low > 0 ? s.low / now.low - 1 : 0)}</span>
          </div>
          {s.high > s.low * 1.01 && (
            <div className="mt-1 text-[12px] leading-relaxed text-fg-3">
              Up to <span className="text-fg-2">{m$(s.high * 30.4)}</span> a month if provisioned capacity (instances, vCores, units) has to grow with it. Usage-driven costs grow on their own; capacity only grows when you or autoscale add it.
            </div>
          )}
        </div>

        <div className="text-[12px] leading-relaxed text-fg-3">
          {e ? (
            e.strong ? (
              <>Cost per million requests: <span className="text-fg-2">{money(e.costPerMillion, a.currency, { precise: true })}</span>, fitted on {e.n} days of {e.source === "rg" ? (a.isRg ? "this group's" : "this subscription's") : "the subscription's"} Application Insights requests (R² {e.r2.toFixed(2)}).</>
            ) : e.source === "subscription" ? (
              <>This {a.isRg ? "group" : "subscription"} has no Application Insights of its own to fit against, so usage-driven cost is scaled in proportion to traffic.</>
            ) : (
              <>Request counts from {e.components.slice(0, 2).join(", ")} don't track this cost closely (R² {e.r2.toFixed(2)}), so usage-driven cost is scaled in proportion instead.</>
            )
          ) : (
            <>No Application Insights request counts to fit against, so usage-driven cost is scaled in proportion to traffic.</>
          )}
        </div>

        {drivers.length > 0 && (
          <div>
            <div className="mb-1 text-[11px] font-medium uppercase tracking-[0.08em] text-fg-3">Biggest usage-driven costs</div>
            {drivers.map((m) => (
              <div key={m.key} className="flex items-center gap-2 py-1 text-[12.5px]">
                <span className="min-w-0 flex-1 truncate text-fg-2" title={`${m.meter} · ${m.category}`}>{m.meter} <span className="text-fg-3">· {m.category}</span></span>
                {m.unitPrice != null && m.unit && <span className="text-[11.5px] tabular text-fg-3">{money(m.unitPrice, a.currency, { precise: true })}/{m.unit}</span>}
                <span className="w-16 text-right tabular text-fg-2">{m$(m.avg7)}/d</span>
                <span className={cn("w-14 text-right text-[11.5px] tabular", (m.growthMonthly ?? 0) > 0.05 ? "text-warn" : (m.growthMonthly ?? 0) < -0.05 ? "text-ok" : "text-fg-3")}>{m.growthMonthly != null ? `${pctText(m.growthMonthly)}/mo` : ""}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
const compactReq = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`);

// ─── Savings ──────────────────────────────────────────────────────────────────
const KIND = { waste: Trash2, schedule: Moon, rightsize: ArrowDownToLine, commit: BadgePercent, config: Settings2 };
const KIND_LABEL = { waste: "Unused", schedule: "Schedule", rightsize: "Right-size", commit: "Commit", config: "Configure" };
export function RecRow({ r, currency }: { r: Rec; currency: string }) {
  const [open, setOpen] = useState(false);
  const Icon = KIND[r.kind];
  return (
    <div className="border-b border-line/60 last:border-0">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-bg-2">
        <Icon className="size-4 shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-fg">{r.title}</span>
          <span className="mt-0.5 flex items-center gap-2 text-[11.5px] text-fg-3">
            <span>{KIND_LABEL[r.kind]}</span>
            <span>·</span>
            <Tip content={G.cost.confidence[r.confidence]}><span className={cn("cursor-help", r.confidence === "high" ? "text-ok" : r.confidence === "medium" ? "text-fg-2" : "text-fg-3")}>{r.confidence} confidence</span></Tip>
            <span>·</span>
            <span>{r.effort} effort</span>
            {r.source === "Azure Advisor" && <><span>·</span><span className="text-accent">Azure Advisor</span></>}
          </span>
        </span>
        <span className={cn("shrink-0 text-right text-[13px] font-medium tabular", r.monthly ? (r.counted ? "text-ok" : "text-fg-3 line-through decoration-fg-3/50") : "text-fg-3")}>
          {r.monthly ? `${money(r.monthly, currency)}/mo` : r.foreign ? (
            <Tip content={{ title: `Advisor's estimate, in ${r.foreign.currency}`, body: `Azure Advisor states this saving in ${r.foreign.currency}, not in your billing currency (${currency}), so it isn't added to the totals.` }}>
              <span className="cursor-help font-normal">{money(r.foreign.monthly, r.foreign.currency)}/mo</span>
            </Tip>
          ) : "—"}
        </span>
        <motion.span animate={{ rotate: open ? 90 : 0 }} transition={{ duration: 0.15 }} className="flex text-fg-3"><ChevronRight className="size-3.5" /></motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.18 }} className="overflow-hidden">
            <div className="space-y-3 pb-4 pl-11 pr-4 text-[12.5px] leading-relaxed">
              <p className="selectable text-fg-2">{r.detail}</p>
              <div>
                <div className="mb-0.5 text-[11px] font-medium uppercase tracking-[0.08em] text-fg-3">What to do</div>
                <p className="selectable text-fg-2">{r.action}</p>
              </div>
              {r.command && (
                <div className="flex items-start gap-2 rounded-md border border-line bg-bg-1 px-3 py-2">
                  <code className="selectable min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-[12px] text-fg">{r.command}</code>
                  <CopyButton text={r.command} label="Copy command" />
                </div>
              )}
              {!r.counted && <p className="text-[12px] text-fg-3">{r.uncountedWhy ?? "Overlaps a suggestion above for the same resource, so it isn't added to the total."}</p>}
              {r.resources.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {r.resources.slice(0, 12).map((x) => (
                    <button key={x.id} onClick={() => openExternal(portalUrl(x.id))} title="Open in the Azure portal" className="inline-flex h-6 items-center gap-1.5 rounded-md border border-line bg-bg-1 px-2 text-[12px] text-fg-2 hover:border-line-2 hover:text-fg">
                      {x.name}{x.monthly > 0 && <span className="tabular text-fg-3">{money(x.monthly, currency)}/mo</span>}<ExternalLink className="size-3 text-fg-3" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ─── Breakdown ────────────────────────────────────────────────────────────────
const ITEM_COLS: Col[] = [
  { key: "name", label: "Name", width: 0, flex: true, min: 240 },
  { key: "total30", label: "Last 30 days", width: 110, align: "right" },
  { key: "avg7", label: "Per day", width: 92, align: "right", title: "Average over the last 7 complete days" },
  { key: "deltaMonthly", label: "Change", width: 120, align: "right", title: "Last 7 days against the 4 weeks before, as a monthly amount" },
  { key: "share", label: "Share", width: 70, align: "right" },
  { key: "spark", label: "8 weeks", width: 118, sortable: false },
];
const METER_COLS: Col[] = [
  { key: "meter", label: "Meter", width: 0, flex: true, min: 240 },
  { key: "kind", label: "Behaves", width: 96 },
  { key: "total30", label: "Last 30 days", width: 110, align: "right" },
  { key: "avg7", label: "Per day", width: 92, align: "right" },
  { key: "growthMonthly", label: "Growth", width: 90, align: "right", title: "Trend of 7-day totals, per month" },
  { key: "unitPrice", label: "Unit price", width: 120, align: "right", title: "Cost divided by billed quantity over 30 days" },
  { key: "spark", label: "8 weeks", width: 118, sortable: false },
];

function Breakdown({ a, raw, focus, onFocused, onOpenRg }: { a: Analysis; raw: CostRaw; focus: string | null; onFocused: () => void; onOpenRg: (rg: string) => void }) {
  const [tab, setTab] = useState<"items" | "meters">("items");
  const [open, setOpen] = useState<string | null>(null);
  const itemCols = useColumns("cost.items", ITEM_COLS);
  const meterCols = useColumns("cost.meters", METER_COLS);
  const rows = useRef(new Map<string, HTMLTableRowElement>());
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!focus) return;
    setTab("items");
    if (a.isRg) setOpen(focus);
    requestAnimationFrame(() => (rows.current.get(focus) ?? root.current)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    onFocused();
  }, [focus, a.isRg, onFocused]);

  // A family's meters are summed over its members.
  const usageOf = (it: ItemStat) => {
    const ids = new Set(it.members ?? [it.key]);
    const m = new Map<string, CostRaw["usage"][number]>();
    for (const u of raw.usage) if (ids.has(u.resourceId)) { const x = m.get(u.meter) ?? { ...u, cost: 0, quantity: 0 }; x.cost += u.cost; x.quantity += u.quantity; m.set(u.meter, x); }
    return [...m.values()].sort((x, y) => y.cost - x.cost);
  };
  const m$ = (n: number) => money(n, a.currency);

  return (
    <section ref={root} className="overflow-hidden rounded-xl border border-line">
      <SectionHead title={a.isRg ? "Resources" : "Resource groups"}>
        <Tabs id="cost-breakdown" value={tab} onChange={setTab} items={[{ value: "items", label: a.isRg ? "By resource" : "By resource group" }, { value: "meters", label: "By meter" }]} />
      </SectionHead>
      <div className="overflow-x-auto">
        {tab === "items" ? (
          <table className="w-full table-fixed text-[12.5px]" style={{ minWidth: itemCols.total }}>
            <thead className="text-[11px] text-fg-3">
              <tr className="border-b border-line">
                {ITEM_COLS.map((c, i) => <Th key={c.key} col={c} columns={itemCols} className={i === 0 ? "py-1.5 pl-4 pr-2" : "px-2 py-1.5"} />)}
              </tr>
            </thead>
            <tbody>
              {sortRows(a.items, itemCols.sort, (it, key) => (it as unknown as Record<string, unknown>)[key]).map((it) => (
                <ItemRow key={it.key} it={it} a={a} open={open === it.key} usage={a.isRg && open === it.key ? usageOf(it) : []}
                  rowRef={(el) => { if (el) rows.current.set(it.key, el); else rows.current.delete(it.key); }}
                  onClick={() => (a.isRg ? setOpen(open === it.key ? null : it.key) : onOpenRg(it.key))} />
              ))}
              {!a.items.length && <tr><td colSpan={ITEM_COLS.length} className="px-4 py-6 text-center text-fg-3">Nothing billed</td></tr>}
            </tbody>
          </table>
        ) : (
          <table className="w-full table-fixed text-[12.5px]" style={{ minWidth: meterCols.total }}>
            <thead className="text-[11px] text-fg-3">
              <tr className="border-b border-line">
                {METER_COLS.map((c, i) => <Th key={c.key} col={c} columns={meterCols} className={i === 0 ? "py-1.5 pl-4 pr-2" : "px-2 py-1.5"} />)}
              </tr>
            </thead>
            <tbody>
              {sortRows(a.meters, meterCols.sort, (m, key) => (m as unknown as Record<string, unknown>)[key]).map((m) => (
                <tr key={m.key} className="border-b border-line/60 last:border-0 hover:bg-bg-2">
                  <td className="truncate py-2 pl-4 pr-2" title={`${m.meter} · ${m.category}${m.resources.length ? ` · ${m.resources.map((r) => r.name).join(", ")}` : ""}`}>
                    <span className="text-fg">{m.meter}</span><span className="ml-2 text-[11.5px] text-fg-3">{m.category}{m.resources[0] ? ` · ${m.resources[0].name}${m.resources.length > 1 ? ` +${m.resources.length - 1}` : ""}` : ""}</span>
                  </td>
                  <td className="px-2 py-2"><Tip content={m.kind === "fixed" ? G.cost.fixed : G.cost.usage}><Chip className={cn("h-5 cursor-help text-[11px]", m.kind === "usage" ? "text-fg" : "text-fg-3")}>{m.kind === "fixed" ? "Fixed" : "Usage"}</Chip></Tip></td>
                  <td className="px-2 py-2 text-right tabular text-fg">{m$(m.total30)}</td>
                  <td className="px-2 py-2 text-right tabular text-fg-2">{m$(m.avg7)}</td>
                  <td className={cn("px-2 py-2 text-right tabular", (m.growthMonthly ?? 0) > 0.05 ? "text-warn" : (m.growthMonthly ?? 0) < -0.05 ? "text-ok" : "text-fg-3")}>{m.growthMonthly != null && Math.abs(m.growthMonthly) >= 0.005 ? `${pctText(m.growthMonthly)}/mo` : "—"}</td>
                  <td className="px-2 py-2 text-right tabular text-fg-3">{m.unitPrice != null ? `${money(m.unitPrice, a.currency, { precise: true })}${m.unit ? `/${m.unit}` : ""}` : "—"}</td>
                  <td className="px-2 py-1"><Sparkline values={m.spark.slice(-56)} color={m.kind === "usage" ? "#ededed" : "#737373"} /></td>
                </tr>
              ))}
              {!a.meters.length && <tr><td colSpan={METER_COLS.length} className="px-4 py-6 text-center text-fg-3">No meter breakdown available</td></tr>}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

// One status per row, the most telling first.
function status(it: ItemStat): { label: string; tone: "default" | "ok" | "accent"; tip: TipContent } | null {
  if (it.members) return { label: "short-lived", tone: "default", tip: { title: "Short-lived resources, grouped", body: `${it.members.length.toLocaleString()} resources that share this name apart from a generated id, such as disks of autoscaled nodes. They're created and deleted constantly, so they're shown together.` } };
  if (it.deleted) return { label: "deleted", tone: "default", tip: { title: "Deleted", body: "Billed in the last 30 days, but no longer exists in the resource group." } };
  if (it.stoppedOn) return { label: "stopped", tone: "ok", tip: { title: "Stopped costing", body: `Nothing billed since ${shortDate(it.stoppedOn)}.` } };
  if (it.isNew) return { label: "new", tone: "accent", tip: { title: "New", body: `First billed on ${shortDate(it.firstSeen!)}.` } };
  return null;
}

function ItemRow({ it, a, open, usage, onClick, rowRef }: { it: ItemStat; a: Analysis; open: boolean; usage: CostRaw["usage"]; onClick: () => void; rowRef: (el: HTMLTableRowElement | null) => void }) {
  const m$ = (n: number, o?: { sign?: boolean }) => money(n, a.currency, o);
  const up = it.deltaMonthly > Math.max(1, 0.05 * it.avgBase * 30);
  const down = it.deltaMonthly < -Math.max(1, 0.05 * it.avgBase * 30);
  return (
    <>
      <tr ref={rowRef} onClick={onClick} className={cn("cursor-default border-b border-line/60 last:border-0 hover:bg-bg-2", open && "bg-bg-2")}>
        <td className="py-2 pl-4 pr-2">
          <div className="flex min-w-0 items-center gap-2">
            {a.isRg ? <motion.span animate={{ rotate: open ? 90 : 0 }} transition={{ duration: 0.15 }} className="flex text-fg-3"><ChevronRight className="size-3" /></motion.span> : <FolderClosed className="size-3.5 shrink-0 text-fg-3" />}
            <span className="min-w-0 truncate text-fg" title={it.members ? `${it.members.length} resources named like ${it.name}` : it.key}>{it.name}</span>
            {it.type && <span className="min-w-0 shrink-[2] truncate text-[11.5px] text-fg-3">{it.members ? `${it.members.length.toLocaleString()} × ${typeLabel(it.type).toLowerCase()}` : typeLabel(it.type)}</span>}
            <span className="flex shrink-0 items-center gap-1">
              {status(it) && <Tip content={status(it)!.tip}><Chip tone={status(it)!.tone} className="h-[18px] px-1.5 text-[10.5px]">{status(it)!.label}</Chip></Tip>}
              {it.env === "nonprod" && a.scopeEnv !== "nonprod" && <Tip content={G.cost.nonprod}><Chip className="h-[18px] px-1.5 text-[10.5px] text-fg-3">non-prod</Chip></Tip>}
            </span>
          </div>
        </td>
        <td className="px-2 py-2 text-right tabular text-fg">{m$(it.total30)}</td>
        <td className="px-2 py-2 text-right tabular text-fg-2">{m$(it.avg7)}</td>
        <td className={cn("px-2 py-2 text-right tabular", up ? "text-warn" : down ? "text-ok" : "text-fg-3")}>
          {it.key === PURCHASES ? <Tip content={{ title: "Billed monthly", body: "Reservations, savings plans and Marketplace subscriptions are charged as lump sums on the same days each month, so a week-on-week change doesn't apply." }}><span className="cursor-help">monthly</span></Tip>
            : it.gone ? <Tip content={{ title: "Nothing billed lately", body: `Cost ${m$(it.avgBase)} a day on average in the four weeks before last week, and nothing in the last 7 days.` }}><span className="cursor-help">none lately</span></Tip>
            : up || down ? <>{m$(it.deltaMonthly, { sign: true })}/mo{it.deltaPct != null && Math.abs(it.deltaPct) < 9.99 ? <span className="ml-1 text-[11px] opacity-80">{pctText(it.deltaPct)}</span> : null}</> : it.avg7 < 0.005 ? "—" : "steady"}
        </td>
        <td className="px-2 py-2 text-right tabular text-fg-3">{it.share >= 0.001 ? pctText(it.share, false) : "<0.1%"}</td>
        <td className="px-2 py-1"><Sparkline values={it.spark} color={up ? "#f5a524" : it.gone ? "#525252" : "#a1a1a1"} /></td>
      </tr>
      {open && (
        <tr className="border-b border-line/60 bg-bg-1">
          <td colSpan={ITEM_COLS.length} className="py-2.5 pl-11 pr-4">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-[12px] text-fg-3">
              {it.inv?.skuName && <span>SKU <span className="text-fg-2">{[it.inv.skuTier, it.inv.skuName].filter(Boolean).join(" · ")}{it.inv.skuCapacity ? ` × ${it.inv.skuCapacity}` : ""}</span></span>}
              {it.inv?.location && <span>Region <span className="text-fg-2">{it.inv.location}</span></span>}
              {it.firstSeen && <span>First billed <span className="text-fg-2">{shortDate(it.firstSeen)}</span></span>}
              {it.members && <span>{it.members.length.toLocaleString()} resources, e.g. <span className="text-fg-2">{it.members[0].split("/").pop()}</span></span>}
              {!it.members && !it.deleted && <button onClick={() => openExternal(portalUrl(it.key))} className="ml-auto inline-flex items-center gap-1.5 text-fg-2 hover:text-fg"><ExternalLink className="size-3" />Open in Azure portal</button>}
            </div>
            {usage.length > 0 && (
              <div className="mt-2 divide-y divide-line/60 rounded-md border border-line">
                {usage.map((u) => (
                  <div key={u.meter} className="grid grid-cols-[minmax(0,1fr)_120px_110px] gap-3 px-3 py-1.5 text-[12px]">
                    <span className="truncate text-fg-2">{u.meter}</span>
                    <span className="text-right tabular text-fg-3">{u.quantity ? `${u.quantity >= 100 ? Math.round(u.quantity).toLocaleString() : u.quantity.toFixed(2)} units` : ""}</span>
                    <span className="text-right tabular text-fg">{m$(u.cost)}</span>
                  </div>
                ))}
                <div className="px-3 py-1 text-[11px] text-fg-3">Meters billed in the last 30 days</div>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
