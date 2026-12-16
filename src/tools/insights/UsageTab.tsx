// Usage: how much telemetry a resource ingests, which daily caps apply, whether data is being collected
// right now, and when a cap stopped collection. Always the last 30 days, independent of the time range.
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CircleCheck, CircleSlash, Clock } from "lucide-react";
import type { AiUsage, Component } from "../../types";
import { api } from "../../lib/api";
import { useQuery } from "../../lib/query";
import { ago, cn } from "../../lib/util";
import { Empty, Spinner, Tip, type TipContent } from "../../ui/ui";
import { OTHER, seriesColor } from "../../ui/palette";

const H = 1000 * 60 * 60;
export const fmtGb = (gb: number | null | undefined) => {
  if (gb == null || !Number.isFinite(gb)) return "—";
  if (gb >= 100) return `${gb.toFixed(0)} GB`;
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = gb * 1000;
  return mb >= 10 ? `${mb.toFixed(0)} MB` : mb >= 0.1 ? `${mb.toFixed(1)} MB` : `${(mb * 1000).toFixed(0)} KB`;
};
const hm = (ms: number) => { const m = Math.round(ms / 6e4); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ""}`.trim() : `${m}m`; };
const utcTime = (iso: string) => new Date(iso).toISOString().slice(11, 16);
const localTime = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const TYPE_LABEL: Record<string, string> = {
  request: "Requests", dependency: "Dependencies", trace: "Traces (logs)", exception: "Exceptions", customEvent: "Custom events", customMetric: "Custom metrics",
  pageView: "Page views", browserTiming: "Browser timings", performanceCounter: "Performance counters", availabilityResult: "Availability tests",
};
const typeLabel = (t: string) => TYPE_LABEL[t] ?? t;

type Outage = { from: number; to: number | null };

// Everything the tab shows, worked out once from the raw usage.
function derive(u: AiUsage, component: Component) {
  const now = Date.now();
  const days = [...new Set(u.daily.map((d) => d.day.slice(0, 10)))].sort();
  const totalsByType = new Map<string, number>();
  for (const d of u.daily) totalsByType.set(d.itemType, (totalsByType.get(d.itemType) ?? 0) + d.GB);
  const types = [...totalsByType.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const top = types.slice(0, 5);
  const byDay = days.map((day) => {
    const rows = u.daily.filter((d) => d.day.startsWith(day));
    const parts = top.map((t) => rows.filter((r) => r.itemType === t).reduce((a, b) => a + b.GB, 0));
    const total = rows.reduce((a, b) => a + b.GB, 0);
    return { day, parts: [...parts, Math.max(0, total - parts.reduce((a, b) => a + b, 0))], total };
  });
  const today = new Date().toISOString().slice(0, 10);
  const complete = byDay.filter((d) => d.day !== today);
  const avg = complete.length ? complete.reduce((a, b) => a + b.total, 0) / complete.length : 0;
  const peak = Math.max(0, ...complete.map((d) => d.total));
  const total30 = byDay.reduce((a, b) => a + b.total, 0);
  const lastSeen = u.daily.reduce<string | null>((m, d) => (d.lastSeen && (!m || d.lastSeen > m) ? d.lastSeen : m), null);

  // Pair each "stopped" with the next "started".
  const outages: Outage[] = [];
  let open: number | null = null;
  const starts: number[] = [];
  for (const e of [...(u.capEvents ?? [])].sort((a, b) => a.at.localeCompare(b.at))) {
    const t = Date.parse(e.at);
    if (e.kind === "stopped" && open == null) open = t;
    else if (e.kind === "started") { starts.push(t); if (open != null) { outages.push({ from: open, to: t }); open = null; } }
  }
  if (open != null) outages.push({ from: open, to: null });
  const ongoing = outages.find((o) => o.to == null) ?? null;
  const recent = outages.filter((o) => o.from > now - 30 * 24 * H);
  const lostMs = recent.reduce((a, o) => a + ((o.to ?? now) - o.from), 0);
  const capDays = new Set(recent.map((o) => new Date(o.from).toISOString().slice(0, 10))).size;

  // How big the cap would need to be: on a day it was hit, the cap's worth of data arrived in the hours
  // between the reset and the stop, so a full day needs about cap × 24 / those hours.
  const wsCap = u.workspace?.capGb ?? null;
  const demand = wsCap
    ? recent.map((o) => { const start = [...starts].reverse().find((s) => s < o.from) ?? o.from - 24 * H; const hrs = (o.from - start) / H; return hrs > 0.5 ? (wsCap * 24) / Math.min(24, hrs) : null; }).filter((x): x is number => x != null)
    : [];
  const need = demand.length ? [...demand].sort((a, b) => a - b)[Math.floor(demand.length / 2)] : null;
  const suggestCap = need ? Math.ceil(need * 1.2 * 2) / 2 : null;

  // The cap counts from the workspace's daily reset (often not midnight), so "today" is since that reset.
  const wsToday = u.sinceReset?.GB ?? null;
  const resetAt = u.sinceReset?.from ?? null;
  const hrs = resetAt ? (now - Date.parse(resetAt)) / H : 0;
  const eta = wsCap && wsToday != null && hrs > 0.25 && wsToday > 0 && wsToday < wsCap ? now + ((wsCap - wsToday) / (wsToday / hrs)) * H : null;
  const nextReset = resetAt ? Date.parse(resetAt) + 24 * H : null;
  const willHit = eta != null && nextReset != null && eta < nextReset ? eta : null;
  const classicCap = u.classicCap?.capGb ?? null;
  const status: { tone: "ok" | "warn" | "bad"; title: string; body: string } =
    ongoing || /overquota|forceoff/i.test(u.workspace?.status ?? "")
      ? { tone: "bad", title: "Stopped: daily cap reached", body: `${u.workspace?.name ?? "The workspace"} stopped accepting data${ongoing ? ` at ${utcTime(new Date(ongoing.from).toISOString())} UTC (${ago(new Date(ongoing.from).toISOString())})` : ""}. Telemetry sent until the cap resets is dropped, not delayed.` }
      : /approaching/i.test(u.workspace?.status ?? "")
        ? { tone: "warn", title: "Close to the daily cap", body: `${u.workspace?.name} has used most of its ${fmtGb(wsCap)} for today.` }
        : lastSeen && now - Date.parse(lastSeen) > 30 * 6e4
          ? { tone: "warn", title: "Quiet", body: `Nothing received for ${ago(lastSeen).replace(" ago", "")}. Collection is on; the apps may be idle or not sending.` }
          : { tone: "ok", title: "Collecting", body: "Data is arriving and no cap is blocking it." };

  return { byDay, top, types, totalsByType, avg, peak, total30, lastSeen, outages, recent, ongoing, lostMs, capDays, need, suggestCap, wsCap, wsToday, resetAt, willHit, classicCap, status, component };
}

export function UsageTab({ component }: { component: Component }) {
  const q = useQuery<AiUsage>(`aiusage:${component.id}`, () => api.ai.usage({ component }));
  const d = useMemo(() => (q.data ? derive(q.data, component) : null), [q.data, component]);
  if (q.loading && !q.data) return <div className="flex h-full items-center justify-center gap-2 text-[13px] text-fg-3"><Spinner /> Reading 30 days of ingestion for {component.name}</div>;
  if (q.error || !q.data || !d) return <Empty icon={<AlertTriangle />} title="Couldn't read usage">{q.error}</Empty>;
  const u = q.data;
  const ws = u.workspace;
  const capPct = d.wsCap && d.wsToday != null ? d.wsToday / d.wsCap : null;

  return (
    <div className="h-full overflow-y-auto">
      <div className="space-y-5 p-5">
        <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line lg:grid-cols-5">
          <Cell label="Collection" tip={{ title: d.status.title, body: d.status.body }}>
            <span className={cn("flex items-center gap-2", d.status.tone === "bad" ? "text-bad" : d.status.tone === "warn" ? "text-warn" : "text-fg")}>
              {d.status.tone === "bad" ? <CircleSlash className="size-4" /> : d.status.tone === "warn" ? <Clock className="size-4" /> : <CircleCheck className="size-4 text-ok" />}
              {d.status.tone === "bad" ? "Stopped" : d.status.tone === "warn" ? d.status.title : "Collecting"}
            </span>
            <Sub>{d.ongoing ? `since ${utcTime(new Date(d.ongoing.from).toISOString())} UTC` : ws?.status ? `workspace: ${ws.status.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}` : "no workspace cap"}</Sub>
          </Cell>
          <Cell label="Last data received" tip={{ title: "Last data received", body: "The newest item of any type in this resource. Telemetry takes 30 seconds to 3 minutes to arrive." }}>
            {d.lastSeen ? ago(d.lastSeen) : "Nothing in 30 days"}
            <Sub>{d.lastSeen ? localTime(d.lastSeen) : ""}</Sub>
          </Cell>
          <Cell label={d.resetAt ? `Since the ${utcTime(d.resetAt)} UTC reset` : "Today vs daily cap"} tip={{ title: "Used against the daily cap", body: ws?.capGb != null ? `${ws.name} has a daily cap of ${fmtGb(ws.capGb)} for everything sent to it, not just this resource. It resets once a day${d.resetAt ? ` at ${utcTime(d.resetAt)} UTC` : ""}; when it's reached, new data is dropped until the reset.${d.willHit ? ` At the rate since the reset, it runs out around ${localTime(new Date(d.willHit).toISOString())}.` : ""}` : "The workspace has no daily cap, so nothing is ever dropped for volume." }}>
            {d.wsToday != null ? fmtGb(d.wsToday) : "—"}
            {d.wsCap ? <span className="ml-1 text-[13px] font-normal text-fg-3">of {fmtGb(d.wsCap)}</span> : null}
            {capPct != null ? (
              <>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-bg-3"><div className={cn("h-full rounded-full", capPct >= 1 ? "bg-bad" : capPct >= 0.8 ? "bg-warn" : "bg-fg-3")} style={{ width: `${Math.min(100, capPct * 100)}%` }} /></div>
                {d.willHit && <div className="mt-1 truncate text-[11.5px] font-normal text-warn">runs out around {new Date(d.willHit).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</div>}
              </>
            ) : <Sub>{ws?.capGb != null ? "workspace volume not readable" : ws ? "no workspace cap" : "classic resource"}</Sub>}
          </Cell>
          <Cell label="Per day, last 30 days" tip={{ title: "Average daily volume", body: "Billed size of everything this resource stored, averaged over complete days. The peak is the busiest single day." }}>
            {fmtGb(d.avg)}
            <Sub>peak {fmtGb(d.peak)} · {fmtGb(d.total30)} in total</Sub>
          </Cell>
          <Cell label="Retention · sampling" tip={{ title: "Retention and sampling", body: "How long data stays searchable, and the share of telemetry the resource keeps (ingestion sampling; sampling in your SDK isn't visible here)." }}>
            {u.component.retentionDays ?? ws?.retentionDays ?? "—"} days
            <Sub>{u.component.sampling == null || u.component.sampling >= 100 ? "no ingestion sampling" : `keeps ${u.component.sampling}%`}{ws?.sku ? ` · ${ws.sku}` : ""}</Sub>
          </Cell>
        </div>

        {d.recent.length > 0 && <Gaps d={d} wsName={ws?.name ?? "the workspace"} u={u} component={component} />}

        <section className="rounded-xl border border-line p-4">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-fg-2">Ingested per day, last 30 days <span className="font-normal text-fg-3">· {u.wsDaily?.length ? `everything sent to ${ws?.name}, this resource in colour` : "this resource, by telemetry type"}</span></span>
            <span className="text-[12px] text-fg-3">Not affected by the time range above</span>
          </div>
          <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-fg-2">
            {d.top.map((t, k) => <span key={t} className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] opacity-85" style={{ background: seriesColor(k) }} />{typeLabel(t)}</span>)}
            {d.types.length > d.top.length && <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px]" style={{ background: OTHER }} />Everything else</span>}
            {u.wsDaily?.length ? <span className="flex items-center gap-1.5 text-fg-3"><span className="size-2.5 rounded-[3px] border border-line-2 bg-[#1c1c1c]" />Other resources in {ws?.name}</span> : null}
            {d.wsCap != null && (d.wsCap <= Math.max(...d.byDay.map((x) => x.total), ...(u.wsDaily ?? []).map((x) => x.GB)) * 2.5
              ? <span className="flex items-center gap-1.5 text-fg-3"><svg width="18" height="8" aria-hidden><line x1="0" x2="18" y1="4" y2="4" stroke="#ff5b4f" strokeWidth="1.5" /></svg>Workspace daily cap ({fmtGb(d.wsCap)})</span>
              : <span className="text-fg-3">Workspace cap {fmtGb(d.wsCap)}, well above any day</span>)}
          </div>
          <DailyChart d={d} u={u} />
        </section>

        <div className="grid gap-5 lg:grid-cols-2">
          <Breakdown title="What fills it" hint="Last 7 days and per day, this resource" rows={aggregate(u.roles, (r) => r.itemType).map(([k, gb]) => ({ key: k, label: typeLabel(k), gb }))} />
          <Breakdown title="By service" hint="Last 7 days and per day, cloud_RoleName" rows={aggregate(u.roles, (r) => r.role || "(no role name)").map(([k, gb]) => ({ key: k, label: k, gb }))} />
        </div>

        {ws && (u.wsResources?.length || u.wsTables?.length) ? (
          <div className="grid gap-5 lg:grid-cols-2">
            {u.wsResources?.length ? (
              <Breakdown title={`Everything writing to ${ws.name}`} hint="Last 7 days and per day · they share one cap"
                rows={u.wsResources.map((r) => ({ key: r.resourceId, label: r.resourceId.split("/").pop() || r.resourceId, gb: r.GB, mark: r.resourceId === component.id.toLowerCase() }))} />
            ) : <div />}
            {u.wsTables?.length ? <Breakdown title={`Tables in ${ws.name}`} hint="Last 7 days and per day, billable" rows={u.wsTables.map((r) => ({ key: r.table, label: r.table, gb: r.GB }))} /> : null}
          </div>
        ) : null}

        {u.errors.length > 0 && (
          <div className="rounded-lg border border-line px-4 py-3 text-[12px] leading-relaxed text-fg-3">
            <div className="mb-1 font-medium text-fg-2">Some details couldn't be read</div>
            {u.errors.map((e) => <div key={e}>{e}</div>)}
          </div>
        )}
      </div>
    </div>
  );
}

const Sub = ({ children }: { children: ReactNode }) => <div className="mt-0.5 truncate text-[11.5px] font-normal text-fg-3">{children}</div>;

function Cell({ label, tip, children }: { label: string; tip: TipContent; children: ReactNode }) {
  return (
    <Tip content={tip} block className="h-full bg-bg">
      <div className="w-full px-4 py-3">
        <div className="truncate text-[11.5px] text-fg-3">{label}</div>
        <div className="mt-1 text-[18px] font-semibold tracking-[-0.02em] tabular text-fg">{children}</div>
      </div>
    </Tip>
  );
}

function aggregate<T>(rows: T[] & { GB: number }[], keyOf: (r: T) => string) {
  const m = new Map<string, number>();
  for (const r of rows as (T & { GB: number })[]) m.set(keyOf(r), (m.get(keyOf(r)) ?? 0) + r.GB);
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function Breakdown({ title, hint, rows, days = 7 }: { title: string; hint: string; rows: { key: string; label: string; gb: number; mark?: boolean }[]; days?: number }) {
  const total = rows.reduce((a, b) => a + b.gb, 0) || 1;
  const max = Math.max(1e-12, ...rows.map((r) => r.gb));
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-line">
      <div className="flex h-10 items-center justify-between gap-3 border-b border-line px-4 text-[12px] font-medium text-fg-2">
        <span className="truncate">{title}</span><span className="truncate font-normal text-fg-3">{hint}</span>
      </div>
      {rows.slice(0, 10).map((r) => (
        <div key={r.key} className="grid grid-cols-[minmax(0,1fr)_72px_68px_84px_36px] items-center gap-3 border-b border-line/60 px-4 py-1.5 text-[12.5px] last:border-0">
          <span className={cn("truncate", r.mark ? "font-medium text-fg" : "text-fg-2")} title={r.key}>{r.label}{r.mark && <span className="ml-2 text-[11px] font-normal text-fg-3">this resource</span>}</span>
          <span className="h-1.5 overflow-hidden rounded-full bg-bg-3"><span className="block h-full rounded-full bg-fg-3" style={{ width: `${(r.gb / max) * 100}%` }} /></span>
          <span className="text-right tabular text-fg">{fmtGb(r.gb)}</span>
          <span className="text-right tabular text-fg-3">{fmtGb(r.gb / days)}/day</span>
          <span className="text-right tabular text-fg-3">{Math.round((r.gb / total) * 100)}%</span>
        </div>
      ))}
      {!rows.length && <div className="px-4 py-6 text-center text-[12.5px] text-fg-3">Nothing ingested</div>}
    </section>
  );
}

// ─── Collection gaps ──────────────────────────────────────────────────────────
function Gaps({ d, wsName, u, component }: { d: ReturnType<typeof derive>; wsName: string; u: AiUsage; component: Component }) {
  // The cap is shared, so say who fills it and how much of it is this resource.
  const senders = u.wsResources ?? [];
  const wsTotal = senders.reduce((a, b) => a + b.GB, 0);
  const mine = senders.find((r) => r.resourceId === component.id.toLowerCase());
  const biggest = senders[0];
  const now = Date.now();
  const dayMs = 24 * H;
  const today0 = Math.floor(now / dayMs) * dayMs;
  const rows = Array.from({ length: 14 }, (_, k) => today0 - (13 - k) * dayMs);
  const avgLost = d.capDays ? d.lostMs / d.capDays : 0;
  return (
    <section className="overflow-hidden rounded-xl border border-bad/30">
      <div className="flex items-start gap-3 border-b border-line bg-bad/5 px-4 py-3">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" />
        <div className="min-w-0 text-[12.5px] leading-relaxed text-fg-2">
          <div className="text-[13px] font-medium text-fg">Telemetry was dropped on {d.capDays} of the last 30 days</div>
          {wsName} reached its {fmtGb(d.wsCap)} daily cap and stopped collecting for {hm(avgLost)} on an average capped day ({hm(d.lostMs)} in total). Requests, failures and logs from those hours are gone, so traces and counts from those hours are incomplete.
          {wsTotal > 0 && mine && biggest && senders.length > 1 ? (
            <> The cap is shared by {senders.length} resources: this one sends about <span className="text-fg">{fmtGb(mine.GB / 7)} a day ({Math.round((mine.GB / wsTotal) * 100)}%)</span>{biggest.resourceId !== mine.resourceId ? <>, and the biggest sender is <span className="text-fg">{biggest.resourceId.split("/").pop()}</span> at {fmtGb(biggest.GB / 7)} a day ({Math.round((biggest.GB / wsTotal) * 100)}%)</> : null}.</>
          ) : null}
          {d.suggestCap && d.wsCap && d.suggestCap > d.wsCap ? (
            <> On capped days the cap ran out after about {Math.round((d.wsCap * 24) / (d.need ?? 1))} hours, which means the apps send roughly <span className="text-fg">{fmtGb(d.need)} a day</span>. A cap of <span className="text-fg">{fmtGb(d.suggestCap)}</span> would cover that with room to spare, or cut what fills it (below).</>
          ) : null}
        </div>
      </div>
      <div className="px-4 py-3">
        <div className="mb-1.5 flex justify-between pl-[72px] text-[10.5px] tabular text-fg-3"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00 UTC</span></div>
        {rows.map((start) => {
          const segs = d.outages.map((o) => ({ a: Math.max(o.from, start), b: Math.min(o.to ?? now, start + dayMs) })).filter((s) => s.b > s.a);
          const label = new Date(start).toLocaleDateString(undefined, { weekday: "short", day: "numeric", timeZone: "UTC" });
          return (
            <div key={start} className="flex h-5 items-center gap-2">
              <span className="w-16 shrink-0 text-[11px] tabular text-fg-3">{label}</span>
              <div className="relative h-2.5 flex-1 overflow-hidden rounded-sm bg-bg-3">
                {start + dayMs > now && <div className="absolute inset-y-0 right-0 bg-bg" style={{ left: `${((now - start) / dayMs) * 100}%` }} />}
                {segs.map((s, i) => (
                  <Tip key={i} content={{ title: "Collection stopped", body: `${localTime(new Date(s.a).toISOString())} to ${s.b >= now - 6e4 ? "now" : localTime(new Date(s.b).toISOString())} (${hm(s.b - s.a)})` }}>
                    <div className="absolute inset-y-0 bg-bad/80" style={{ left: `${((s.a - start) / dayMs) * 100}%`, width: `${Math.max(0.4, ((s.b - s.a) / dayMs) * 100)}%` }} />
                  </Tip>
                ))}
              </div>
            </div>
          );
        })}
        <div className="mt-1.5 pl-[72px] text-[11px] text-fg-3">Red is when the cap had stopped collection, from the workspace's own ingestion log.</div>
      </div>
    </section>
  );
}

// ─── Daily chart ──────────────────────────────────────────────────────────────
// Rounds an axis maximum up to 1, 2, 2.5 or 5 times a power of ten, so every tick is a round number.
function niceMax(v: number) {
  const p = 10 ** Math.floor(Math.log10(v || 1));
  return ([1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= v) ?? v);
}
function DailyChart({ d, u }: { d: ReturnType<typeof derive>; u: AiUsage }) {
  const root = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(800);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!root.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(320, e.contentRect.width)));
    ro.observe(root.current);
    return () => ro.disconnect();
  }, []);
  const Hh = 200, P = { l: 58, r: 8, t: 10, b: 22 };
  const days = d.byDay;
  const ws = new Map((u.wsDaily ?? []).map((x) => [x.day.slice(0, 10), x.GB]));
  const showWs = (u.wsDaily?.length ?? 0) > 0;
  const dataMax = Math.max(1e-9, ...days.map((x) => x.total), ...(showWs ? [...ws.values()] : []));
  // Draw the cap only when it's within reach of the data; a cap far above would flatten every bar.
  const capOn = d.wsCap != null && d.wsCap <= dataMax * 2.5;
  const max = niceMax(Math.max(dataMax, capOn ? d.wsCap! : 0) * 1.08);
  const plotW = w - P.l - P.r, plotH = Hh - P.t - P.b;
  const col = plotW / Math.max(1, days.length);
  const gap = col > 6 ? 2 : 1;
  const y = (v: number) => P.t + plotH - (v / max) * plotH;
  const ticks = [0, max / 4, max / 2, (3 * max) / 4, max];
  // The rest of the workspace: its total that day minus this resource.
  const others = (day: string) => (showWs ? Math.max(0, (ws.get(day) ?? 0) - (days.find((x) => x.day === day)?.total ?? 0)) : 0);
  const h = hover != null ? days[hover] : null;
  return (
    <div ref={root} className="relative" onMouseLeave={() => setHover(null)}>
      <svg width={w} height={Hh} className="block" role="img" aria-label="Ingested data per day">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={P.l} x2={w - P.r} y1={y(v)} y2={y(v)} stroke="#262626" strokeDasharray={v ? "2 4" : undefined} />
            <text x={P.l - 8} y={y(v) + 3.5} textAnchor="end" className="fill-fg-3 text-[10.5px] tabular">{fmtGb(v)}</text>
          </g>
        ))}
        {days.map((x, i) => {
          let acc = 0;
          return (
            <g key={x.day} opacity={hover != null && hover !== i ? 0.6 : 0.85}>
              {x.parts.map((v, k) => {
                if (v <= 0) return null;
                const y0 = y(acc), y1 = y(acc + v);
                acc += v;
                return <rect key={k} x={P.l + i * col + gap / 2} y={y1} width={Math.max(1, col - gap)} height={Math.max(0, y0 - y1 - (k ? 1 : 0))} fill={k < d.top.length ? seriesColor(k) : OTHER} rx={1} />;
              })}
              {others(x.day) > 0 && <rect x={P.l + i * col + gap / 2} y={y(acc + others(x.day))} width={Math.max(1, col - gap)} height={Math.max(0, y(acc) - y(acc + others(x.day)) - 1)} fill="#1c1c1c" stroke="#333333" strokeWidth={1} rx={1} />}
            </g>
          );
        })}
        {capOn && <line x1={P.l} x2={w - P.r} y1={y(d.wsCap!)} y2={y(d.wsCap!)} stroke="#ff5b4f" strokeWidth={1.25} opacity={0.8} />}
        {days.map((x, i) => (new Date(`${x.day}T00:00:00Z`).getUTCDate() % 7 === 1 ? <text key={x.day} x={P.l + i * col} y={Hh - 6} className="fill-fg-3 text-[10.5px]">{new Date(`${x.day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}</text> : null))}
        {days.map((x, i) => <rect key={x.day} x={P.l + i * col} y={P.t} width={col} height={plotH} fill="transparent" onMouseEnter={() => setHover(i)} />)}
      </svg>
      {h && (
        <div className="pointer-events-none absolute top-1 z-10 w-[230px] -translate-x-1/2 rounded-lg border border-line-2 bg-bg-2 px-3 py-2 text-[12px] shadow-[0_8px_24px_rgba(0,0,0,0.5)]" style={{ left: Math.min(Math.max(P.l + hover! * col + col / 2, 120), w - 120) }}>
          <div className="flex justify-between"><span className="font-medium text-fg">{new Date(`${h.day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })}</span><span className="tabular text-fg">{fmtGb(h.total)} <span className="text-fg-3">this resource</span></span></div>
          <div className="mt-1 space-y-0.5">
            {h.parts.map((v, k) => (v > 0 ? (
              <div key={k} className="flex items-center gap-2 text-fg-2"><span className="size-2 rounded-[2px]" style={{ background: k < d.top.length ? seriesColor(k) : OTHER }} /><span className="flex-1 truncate">{k < d.top.length ? typeLabel(d.top[k]) : "Everything else"}</span><span className="tabular">{fmtGb(v)}</span></div>
            ) : null))}
          </div>
          {showWs && <div className="mt-1 border-t border-line pt-1 text-fg-3">Other resources: {fmtGb(others(h.day))}<br />Whole workspace: <span className="text-fg-2">{fmtGb(ws.get(h.day) ?? 0)}</span>{d.wsCap ? ` of the ${fmtGb(d.wsCap)} cap` : ""}</div>}
        </div>
      )}
    </div>
  );
}
