// The cost analysis: run rate, forecast, anomalies, what's fixed and what follows load, how cost scales
// with traffic, and rule-based savings. Pure functions over CostRaw, no AI and no network, so every number
// can be traced back to the billing data and the rule that produced it.
//
// Statistics are robust by design (medians, MAD, Theil–Sen), because cost series are full of outliers:
// a one-off egress spike must not bend the forecast, and a resource added last week is a step, not a trend.
import type { AdvisorRec, CostRaw, InventoryItem } from "../../types";

// ─── Small statistics ─────────────────────────────────────────────────────────
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
export function quantile(xs: number[], q: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}
const median = (xs: number[]) => quantile(xs, 0.5);
const mad = (xs: number[]) => { const m = median(xs); return median(xs.map((x) => Math.abs(x - m))); };
const range = (a: number, b: number) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

// Theil–Sen: the median of all pairwise slopes. Ignores up to ~29% outliers. lo/hi are the 20th and 80th
// percentile slopes, used as a plausible range for the trend.
function theilSen(xs: number[], ys: number[]) {
  const slopes: number[] = [];
  for (let i = 0; i < xs.length; i++) for (let j = i + 1; j < xs.length; j++) if (xs[j] !== xs[i]) slopes.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
  if (!slopes.length) return { slope: 0, lo: 0, hi: 0 };
  return { slope: median(slopes), lo: quantile(slopes, 0.2), hi: quantile(slopes, 0.8) };
}
function pearson(xs: number[], ys: number[]) {
  const mx = mean(xs), my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; syy += (ys[i] - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

// ─── Money ────────────────────────────────────────────────────────────────────
const formatters = new Map<string, Intl.NumberFormat>();
export function money(n: number | null | undefined, currency: string, opts: { precise?: boolean; sign?: boolean; whole?: boolean } = {}) {
  if (n == null || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  const digits = opts.whole && Number.isInteger(n) ? 0 : a < 100 || (opts.precise && a < 1000) ? 2 : 0;
  const compact = a >= 100_000;
  const key = `${currency}|${digits}|${compact}|${opts.sign}`;
  if (!formatters.has(key)) {
    try {
      formatters.set(key, new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: compact ? 0 : digits, maximumFractionDigits: compact ? 1 : digits, notation: compact ? "compact" : "standard", signDisplay: opts.sign ? "exceptZero" : "auto" }));
    } catch {
      formatters.set(key, new Intl.NumberFormat(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits, signDisplay: opts.sign ? "exceptZero" : "auto" }));
    }
  }
  return formatters.get(key)!.format(n);
}
export const pctText = (f: number, sign = true) => `${sign && f > 0 ? "+" : ""}${(f * 100).toFixed(Math.abs(f) < 0.1 ? 1 : 0)}%`;
const DAY_MS = 864e5;
const MONTH = 30.4;
export const shortDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
// The same day next month (or the month after), clamped to the month's length: 31 Jan → 28 Feb.
const addMonths = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
};
// Reservations, savings plans and Marketplace charges arrive as one series under this key (see electron/costs.js).
export const PURCHASES = "(purchases)";
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

// ─── Naming ───────────────────────────────────────────────────────────────────
const TYPE_LABELS: Record<string, string> = {
  "microsoft.compute/virtualmachines": "Virtual machine", "microsoft.compute/disks": "Managed disk", "microsoft.compute/snapshots": "Snapshot",
  "microsoft.compute/virtualmachinescalesets": "VM scale set", "microsoft.web/serverfarms": "App Service plan", "microsoft.web/sites": "App / function app",
  "microsoft.sql/servers/databases": "SQL database", "microsoft.sql/servers/elasticpools": "SQL elastic pool", "microsoft.sql/servers": "SQL server",
  "microsoft.storage/storageaccounts": "Storage account", "microsoft.servicebus/namespaces": "Service Bus", "microsoft.eventhub/namespaces": "Event Hubs",
  "microsoft.operationalinsights/workspaces": "Log Analytics", "microsoft.insights/components": "Application Insights", "microsoft.keyvault/vaults": "Key Vault",
  "microsoft.network/publicipaddresses": "Public IP", "microsoft.network/loadbalancers": "Load balancer", "microsoft.network/applicationgateways": "Application gateway",
  "microsoft.network/natgateways": "NAT gateway", "microsoft.network/virtualnetworkgateways": "VPN gateway", "microsoft.network/frontdoors": "Front Door",
  "microsoft.cdn/profiles": "CDN / Front Door", "microsoft.containerservice/managedclusters": "AKS cluster", "microsoft.app/containerapps": "Container app",
  "microsoft.app/managedenvironments": "Container Apps environment", "microsoft.containerregistry/registries": "Container registry",
  "microsoft.documentdb/databaseaccounts": "Cosmos DB", "microsoft.cache/redis": "Redis cache", "microsoft.search/searchservices": "AI Search",
  "microsoft.cognitiveservices/accounts": "AI services", "microsoft.apimanagement/service": "API Management", "microsoft.dbforpostgresql/flexibleservers": "PostgreSQL",
  "microsoft.dbformysql/flexibleservers": "MySQL", "microsoft.logic/workflows": "Logic app", "microsoft.datafactory/factories": "Data Factory",
  "microsoft.signalrservice/signalr": "SignalR", "microsoft.recoveryservices/vaults": "Backup vault",
};
// Type from a resource id: /providers/microsoft.sql/servers/x/databases/y → microsoft.sql/servers/databases.
export function typeOfId(id: string) {
  const m = /\/providers\/([^/]+)\/(.+)$/i.exec(id);
  if (!m) return null;
  const parts = m[2].split("/");
  return [m[1], ...parts.filter((_, i) => i % 2 === 0)].join("/").toLowerCase();
}
export const typeLabel = (type: string | null | undefined) => (type ? TYPE_LABELS[type] ?? type.split("/").pop()!.replace(/([a-z])([A-Z])/g, "$1 $2") : "");
export function nameOfId(id: string) {
  const m = /\/providers\/[^/]+\/(.+)$/i.exec(id);
  if (!m) return id.split("/").pop() || id;
  const parts = m[1].split("/");
  return parts.filter((_, i) => i % 2 === 1).join("/");
}
export const portalUrl = (id: string) => `https://portal.azure.com/#@/resource${id}`;

// Production or not, from tags first (they're deliberate), then the resource and group names.
const NONPROD = /(^|[-_.\s])(dev|devtest|test|tst|qa|uat|sandbox|sbx|staging|stage|stg|ci|preview|nonprod|non-prod|demo|lab|poc|play)(?=$|[-_.\s\d])/i;
const PROD = /(^|[-_.\s])(prod|prd|production|live|prod\d)(?=$|[-_.\s\d])/i;
export type Env = "prod" | "nonprod" | "unknown";
export function envOf(...names: (string | null | undefined)[]): Env {
  for (const n of names) {
    if (!n) continue;
    if (PROD.test(n)) return "prod";
    if (NONPROD.test(n)) return "nonprod";
  }
  return "unknown";
}
// Subscription names are often CamelCase ("AcmeTestSubscription"), so they're matched more loosely.
export const envOfSub = (name?: string): Env => (!name ? "unknown" : /prod|production|live/i.test(name) ? "prod" : /dev|test|sandbox|staging|nonprod|non-prod|\bqa\b|uat|demo/i.test(name) ? "nonprod" : "unknown");
function envOfResource(r: InventoryItem | undefined, rg: string | null, subName?: string): Env {
  if (!r) { const e = envOf(rg); return e !== "unknown" ? e : envOfSub(subName); }
  const tag = Object.entries(r.tags ?? {}).find(([k]) => /^(env|environment|stage|tier)$/i.test(k))?.[1];
  const e = envOf(tag, r.name, r.resourceGroup, rg);
  return e !== "unknown" ? e : envOfSub(subName);
}

// ─── Families of short-lived resources ────────────────────────────────────────
// Autoscaling creates and deletes resources named with a GUID or hash (an AKS node's disks, a scale set's
// instances, a pipeline's temporary VMs). Hundreds of one-day items are noise, so in a resource group, three
// or more that share a name apart from that id become one row.
const HASHY = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|[0-9a-f]{16,}/gi;
export const isFamily = (key: string) => key.startsWith("family:");
function groupFamilies(raw: CostRaw) {
  const members = new Map<string, string[]>();
  if (!raw.rg) return { raw, members };
  const byFam = new Map<string, CostRaw["items"]>();
  for (const it of raw.items) {
    const name = nameOfId(it.key);
    const fam = name.replace(HASHY, "*");
    if (fam === name) continue;
    const k = `family:${typeOfId(it.key) ?? ""}|${fam}`;
    byFam.set(k, [...(byFam.get(k) ?? []), it]);
  }
  const grouped = new Set<string>();
  const items: CostRaw["items"] = [];
  for (const [k, list] of byFam) {
    if (list.length < 3) continue;
    list.forEach((x) => grouped.add(x.key));
    members.set(k, list.map((x) => x.key));
    items.push({ key: k, daily: list[0].daily.map((_, i) => sum(list.map((x) => x.daily[i] ?? 0))) });
  }
  if (!grouped.size) return { raw, members };
  return { raw: { ...raw, items: [...raw.items.filter((x) => !grouped.has(x.key)), ...items] }, members };
}
// AKS repeats the pool name in disk names ("aks-pool1aks-pool1-disk1_…"); show it once.
const familyName = (key: string) => key.split("|").slice(1).join("|").replace(/\*/g, "…").replace(/^(.{6,}?)-?\1/, "$1");

// ─── Types ────────────────────────────────────────────────────────────────────
export type DayState = "complete" | "settling" | "partial";
export type DayPoint = { date: string; total: number; state: DayState; stack: number[]; anomaly?: Anomaly };
export type ForecastPoint = { date: string; mid: number; lo: number; hi: number };
export type Band = { mid: number; lo: number; hi: number };
export type Driver = { key: string; name: string; delta: number; actual: number; typical: number };
export type Anomaly = { date: string; index: number; actual: number; expected: number; kind: "spike" | "drop"; score: number; drivers: Driver[] };
export type Shift = { date: string; index: number; before: number; after: number; drivers: Driver[] };
export type ItemStat = {
  key: string; name: string; type: string | null; total30: number; avg7: number; avgBase: number; deltaMonthly: number; deltaPct: number | null;
  share: number; spark: number[]; firstSeen: string | null; isNew: boolean; stoppedOn: string | null; deleted: boolean; gone: boolean; env: Env; inv?: InventoryItem; daily: number[];
  members: string[] | null; // resource ids, for a family of short-lived resources
};
export type MeterStat = {
  key: string; category: string; meter: string; total30: number; avg7: number; kind: "fixed" | "usage"; cv: number; growthMonthly: number | null;
  quantity30: number | null; unit: string | null; unitPrice: number | null; resources: { id: string; name: string; cost: number }[]; spark: number[];
};
export type Insight = { id: string; tone: "bad" | "warn" | "good" | "info"; title: string; body: string; date?: string; focus?: string; weight: number };
export type Rec = {
  id: string; title: string; detail: string; action: string; command?: string; monthly: number | null; confidence: "high" | "medium" | "low";
  effort: "low" | "medium" | "high"; kind: "waste" | "rightsize" | "schedule" | "commit" | "config"; source: "Azimuth" | "Azure Advisor";
  // Advisor only: the scope it was raised for, and a saving stated in a currency other than the bill's.
  scopeId?: string; foreign?: { monthly: number; currency: string };
  resources: { id: string; name: string; monthly: number }[]; counted: boolean;
  // Why it isn't added to the total, when it isn't.
  uncountedWhy?: string;
};
export type Elasticity = {
  reqPerDay: number; costPerMillion: number; intercept: number; slope: number; r2: number; n: number; strong: boolean;
  components: string[]; source: "rg" | "subscription"; points: { x: number; y: number; date: string }[];
};
export type Mix = { fixed30: number; usage30: number; fixedDaily: number; usageDaily: number; capacityDaily: number; byMeters: boolean };

export type Analysis = {
  currency: string; scopeLabel: string; isRg: boolean; noun: string; today: string; lastComplete: string; settling: number; months: number; from: string;
  raw: CostRaw; // with families grouped
  scopeEnv: Env;
  days: DayPoint[]; stackKeys: { key: string; name: string }[]; forecast: ForecastPoint[];
  weekdayFactors: number[]; weekendEffect: number | null;
  kpi: {
    yesterday: number; yesterdayState: DayState; runRate: number; runRatePrev: number; runRateChange: number | null;
    mtd: number; mtdComplete: number; mtdDays: number; month: Band; monthLabel: string; lastMonth: number | null; lastMonthLabel: string; lastMonthToDate: number | null;
    next30: Band; trendMonthly: number; trendSignificant: boolean; annual: number; total90: number;
    // Purchases that recur monthly (reservations, savings plans, Marketplace), and the days they were billed.
    recurringMonthly: number; purchaseDays: string[];
  };
  anomalies: Anomaly[]; shifts: Shift[];
  items: ItemStat[]; meters: MeterStat[]; mix: Mix; elasticity: Elasticity | null;
  insights: Insight[]; recs: Rec[];
  // likely: high and medium confidence; possible: everything with an estimate; quick: high confidence, low effort.
  savings: { likely: number; possible: number; quick: number; count: number };
  warnings: string[];
};

// Compute and capacity meters that have to grow (instances, vCores) when load outgrows them.
const CAPACITY_CATEGORY = /virtual machines|app service|sql (database|managed)|cosmos|redis|kubernetes|container apps|container instances|service bus|event hubs|postgres|mysql|api management|cognitive search|ai search|signalr|application gateway|spring/i;
const USAGE_HINT = /operation|transaction|ingestion|execution|transfer|egress|bandwidth|request|message|gb-s|calls?\b|tokens?|quer|read|write|stored|processed|retention|events?\b|egress|scan|requests units|ru\b/i;
const FIXED_HINT = /hours?|\bhrs?\b|instance|vcore|dtu|base unit|messaging unit|capacity|\bapp\b|node|disk|ip\b|ipv4|static|reserved|plan|gateway|units?\b|\bv\d\b|throughput|standard s\d|premium p\d/i;
function unitOf(meter: string, category: string) {
  if (/data (ingestion|transfer|retention|stored|processed)|bandwidth|egress|\bgb\b|ingestion/i.test(meter) || /bandwidth/i.test(category)) return /stored|retention/i.test(meter) ? "GB-month" : "GB";
  if (/hours?|\bapp\b|\bv\d\b|vcore|instance/i.test(meter)) return "hour";
  return null;
}

// ─── Analysis ─────────────────────────────────────────────────────────────────
// `names`, `envs` and `noun` let the all-subscriptions page analyse rows that aren't resource groups
// (subscriptions, or resource groups keyed by subscription) with the same engine.
export type AnalyzeOpts = { subName?: string; label?: string; noun?: string; names?: Map<string, string>; envs?: Map<string, Env> };
export function analyze(input: CostRaw, opts: AnalyzeOpts = {}): Analysis {
  const { raw, members } = groupFamilies(input);
  const N = raw.days.length;
  const isRg = !!raw.rg;
  const cur = raw.currency;
  const m$ = (n: number) => money(n, cur);
  const invById = new Map(raw.inventory.map((r) => [r.id.toLowerCase(), r]));
  // Purchases are billed as lump sums once a month. They count in every billed total, but the model (spikes,
  // weekday pattern, trend) runs on usage alone, and purchases are forecast as recurring on the same days.
  const P = raw.days.map((_, i) => raw.items.find((it) => it.key === PURCHASES)?.daily[i] ?? 0);
  const billed = raw.days.map((_, i) => sum(raw.items.map((it) => it.daily[i] ?? 0)));
  const totals = billed.map((b, i) => b - P[i]);

  // Same weekday over the previous four weeks: a first, model-free expectation for recent days.
  const sameWeekday = (i: number) => median([7, 14, 21, 28].map((k) => totals[i - k]).filter((v) => v !== undefined));

  // ── 1. Which days are complete. Today is always partial; cost data lags, so the last two days are
  // "settling" while they're well below what the same weekday usually costs.
  const state: DayState[] = totals.map(() => "complete");
  state[N - 1] = "partial";
  for (const i of [N - 3, N - 2]) if (i >= 28 && totals[i] < 0.75 * sameWeekday(i)) for (let k = i; k < N - 1; k++) state[k] = "settling";
  let E = N - 1;
  while (E > 0 && state[E] !== "complete") E--;
  const settling = state.filter((s) => s === "settling").length;

  // ── 2. Weekday pattern: each weekday's median ratio to its surrounding week, over the last 8 weeks.
  const W0 = Math.max(0, E - 55);
  const ratios: number[][] = [[], [], [], [], [], [], []];
  for (let i = W0; i <= E; i++) {
    const win = range(Math.max(W0, i - 3), Math.min(E, i + 3)).map((k) => totals[k]);
    const m = mean(win);
    if (m > 0 && win.length >= 5) ratios[weekday(raw.days[i])].push(totals[i] / m);
  }
  let factors = ratios.map((r) => (r.length >= 3 ? median(r) : 1));
  const fm = mean(factors) || 1;
  factors = factors.map((f) => f / fm);
  const hasWeekly = E - W0 >= 20 && Math.max(...factors) - Math.min(...factors) > 0.08;
  if (!hasWeekly) factors = factors.map(() => 1);
  const f = (i: number) => factors[weekday(raw.days[i] ?? addDays(raw.days[N - 1], i - N + 1))] || 1;
  const weekendEffect = hasWeekly ? (factors[0] + factors[6]) / 2 / (mean(factors.slice(1, 6)) || 1) - 1 : null;
  const z = totals.map((y, i) => y / f(i)); // deseasonalised

  // ── 3. Anomalies: each day against the median of the 14 days before it, in robust standard deviations.
  const runRateGuess = mean(range(Math.max(0, E - 6), E).map((i) => totals[i]));
  const minAbs = Math.max(0.5, 0.02 * runRateGuess);
  const flagged = new Set<number>();
  const anomalies: Anomaly[] = [];
  for (let i = Math.max(14, E - 59); i <= E; i++) {
    const base = range(i - 14, i - 1).filter((k) => !flagged.has(k)).map((k) => z[k]);
    if (base.length < 7) continue;
    const m = median(base);
    const s = Math.max(1.4826 * mad(base), 0.05 * m, 0.01);
    // When costs follow the week, a Saturday is judged against previous Saturdays.
    const same = hasWeekly ? [7, 14, 21, 28].map((k) => i - k).filter((k) => k >= 0 && !flagged.has(k)).map((k) => totals[k]) : [];
    const expected = same.length >= 3 ? median(same) : m * f(i);
    const score = (totals[i] - expected) / (s * f(i));
    const d = totals[i] - expected;
    if ((score > 4 && d > Math.max(0.2 * expected, minAbs)) || (score < -4 && -d > Math.max(0.3 * expected, minAbs))) {
      flagged.add(i);
      anomalies.push({ date: raw.days[i], index: i, actual: totals[i], expected, kind: d > 0 ? "spike" : "drop", score, drivers: driversAt(i, 14) });
    }
  }
  // Runs of three or more flagged days are a change in level, not spikes.
  const runs: number[][] = [];
  for (const a of anomalies) {
    const last = runs[runs.length - 1];
    if (last && a.index === last[last.length - 1] + 1 && anomalies.find((x) => x.index === last[0])!.kind === a.kind) last.push(a.index);
    else runs.push([a.index]);
  }
  const spikeIdx = new Set(runs.filter((r) => r.length < 3).flat());
  const spikes = anomalies.filter((a) => spikeIdx.has(a.index));

  // What each item usually costs on that day: the same weekday in the previous four weeks when costs
  // follow the week, otherwise the previous two weeks.
  function driversAt(i: number, lookback: number): Driver[] {
    const ref = hasWeekly ? [7, 14, 21, 28].map((k) => i - k).filter((k) => k >= 0) : range(Math.max(0, i - lookback), i - 1);
    return raw.items
      .map((it) => {
        const typical = median(ref.map((k) => it.daily[k] ?? 0));
        return { key: it.key, name: nameOf(it.key), delta: (it.daily[i] ?? 0) - typical, actual: it.daily[i] ?? 0, typical };
      })
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 4)
      .filter((d) => Math.abs(d.delta) > 0.01);
  }
  function nameOf(key: string) {
    if (key === PURCHASES) return "Reservations & purchases";
    const named = opts.names?.get(key);
    if (named) return named;
    if (!isRg) return key === "(none)" ? "Outside any resource group" : key;
    if (isFamily(key)) return familyName(key);
    return invById.get(key)?.name ?? nameOfId(key);
  }

  // ── 4. Level shift: the best single split of the last 8 weeks into two flat levels, accepted only if it
  // explains the data clearly better than one straight line. After a shift, only the new level is fitted.
  const fitAll = range(W0, E).filter((i) => !spikeIdx.has(i));
  const absDev = (idx: number[], c: number) => sum(idx.map((i) => Math.abs(z[i] - c)));
  let shift: Shift | null = null;
  let fitFrom = Math.max(W0, E - 41);
  if (fitAll.length >= 21) {
    const ts = theilSen(fitAll, fitAll.map((i) => z[i]));
    const icpt = median(fitAll.map((i) => z[i] - ts.slope * i));
    const lineCost = sum(fitAll.map((i) => Math.abs(z[i] - (icpt + ts.slope * i))));
    const allCost = absDev(fitAll, median(fitAll.map((i) => z[i])));
    let best = { cost: Infinity, k: -1, before: 0, after: 0 };
    for (let k = W0 + 7; k <= E - 4; k++) {
      const left = fitAll.filter((i) => i < k), right = fitAll.filter((i) => i >= k);
      if (left.length < 7 || right.length < 4) continue;
      const ml = median(left.map((i) => z[i])), mr = median(right.map((i) => z[i]));
      const c = absDev(left, ml) + absDev(right, mr);
      if (c < best.cost) best = { cost: c, k, before: ml, after: mr };
    }
    const jump = best.before > 0 ? Math.abs(best.after - best.before) / best.before : 0;
    if (best.k > 0 && allCost > 0 && (allCost - best.cost) / allCost > 0.35 && best.cost < 0.7 * lineCost && jump > 0.1 && Math.abs(best.after - best.before) > minAbs) {
      const k = best.k;
      shift = {
        date: raw.days[k], index: k, before: best.before, after: best.after,
        drivers: raw.items
          .map((it) => {
            const before = median(range(Math.max(0, k - 14), k - 1).map((x) => it.daily[x] ?? 0));
            const after = median(range(k, E).map((x) => it.daily[x] ?? 0));
            return { key: it.key, name: nameOf(it.key), delta: after - before, actual: after, typical: before };
          })
          .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
          .slice(0, 3)
          .filter((d) => Math.abs(d.delta) > 0.01),
      };
      fitFrom = k;
    }
  }

  // ── 5. Trend and level on the fit window, then a damped forecast with a plausible range.
  const fit = range(fitFrom, E).filter((i) => !spikeIdx.has(i));
  const tsr = fit.length >= 10 ? theilSen(fit, fit.map((i) => z[i])) : { slope: 0, lo: 0, hi: 0 };
  const last7 = fit.slice(-7);
  let level = median(last7.map((i) => z[i] + tsr.slope * (E - i)));
  if (!Number.isFinite(level) || level < 0) level = 0;
  const clamp = (s: number) => Math.min(Math.max(s, (-0.5 * level) / 30), level / 30);
  const slope = clamp(tsr.slope), slopeLo = clamp(Math.min(tsr.lo, tsr.slope)), slopeHi = clamp(Math.max(tsr.hi, tsr.slope));
  const resid = fit.map((i) => z[i] - (level - slope * (E - i)));
  const sigma = Math.max(1.4826 * mad(resid), 0.02 * level);
  const PHI = 0.995;
  const damped = (h: number) => (h <= 0 ? 0 : (PHI * (1 - PHI ** h)) / (1 - PHI));
  const at = (h: number, s: number) => Math.max(0, level + s * damped(h));
  const forecastDay = (i: number): ForecastPoint => {
    const h = i - E, fi = f(i);
    return {
      date: i < N ? raw.days[i] : addDays(raw.days[N - 1], i - N + 1),
      mid: at(h, slope) * fi,
      lo: Math.max(0, at(h, slopeLo) * fi - 1.28 * sigma * fi),
      hi: at(h, slopeHi) * fi + 1.28 * sigma * fi,
    };
  };
  // One month of purchases (the last 31 days, so a charge on the 31st isn't missed) that also happened about a month before (or where there's no earlier month
  // to check) recur: forecast them on the same day next month and the month after.
  const planned = new Map<string, number>();
  let recurring30 = 0;
  const purchaseDays: string[] = [];
  for (const i of range(Math.max(0, E - 30), E)) {
    if (Math.abs(P[i]) < 0.01) continue;
    const before = raw.days.indexOf(addMonths(raw.days[i], -1));
    const repeats = before < 0 || range(Math.max(0, before - 2), Math.min(N - 1, before + 2)).some((k) => Math.abs(P[k] - P[i]) <= 0.25 * Math.abs(P[i]));
    if (!repeats) continue;
    recurring30 += P[i];
    purchaseDays.push(raw.days[i]);
    for (const n of [1, 2]) { const d = addMonths(raw.days[i], n); planned.set(d, (planned.get(d) ?? 0) + P[i]); }
  }
  const plannedAt = (i: number) => planned.get(i < N ? raw.days[i] : addDays(raw.days[N - 1], i - N + 1)) ?? 0;
  const withPlanned = (p: ForecastPoint, i: number): ForecastPoint => { const x = i < N ? Math.max(P[i], plannedAt(i)) : plannedAt(i); return x ? { ...p, mid: p.mid + x, lo: p.lo + x, hi: p.hi + x } : p; };
  const forecast = range(E + 1, N - 1 + 60).map((i) => withPlanned(forecastDay(i), i));
  // A total over future days (indices beyond E). Noise adds up as √n; trend uncertainty adds linearly.
  const sumForecast = (from: number, to: number, floorActual = false): Band => {
    const idx = range(Math.max(from, E + 1), to);
    if (!idx.length) return { mid: 0, lo: 0, hi: 0 };
    let mid = 0, lo = 0, hi = 0;
    for (const i of idx) {
      const fi = f(i), h = i - E;
      const actual = floorActual && i < N ? totals[i] : 0;
      mid += Math.max(actual, at(h, slope) * fi);
      lo += Math.max(actual, at(h, slopeLo) * fi);
      hi += Math.max(actual, at(h, slopeHi) * fi);
    }
    const noise = 1.28 * sigma * Math.sqrt(idx.length);
    const extra = sum(idx.map((i) => (i < N ? Math.max(P[i], plannedAt(i)) : plannedAt(i))));
    return { mid: mid + extra, lo: Math.max(0, lo - noise) + extra, hi: hi + noise + extra };
  };

  // ── 6. Headline numbers.
  const today = raw.days[N - 1];
  const monthKey = today.slice(0, 7);
  const inMonth = (i: number, key: string) => raw.days[i]?.startsWith(key);
  const monthIdx = range(0, N - 1).filter((i) => inMonth(i, monthKey));
  const monthStart = monthIdx[0] ?? N - 1;
  const firstOfMonth = new Date(`${monthKey}-01T00:00:00Z`);
  const daysInMonth = new Date(Date.UTC(firstOfMonth.getUTCFullYear(), firstOfMonth.getUTCMonth() + 1, 0)).getUTCDate();
  const monthEnd = monthStart + daysInMonth - 1;
  const mtdComplete = sum(monthIdx.filter((i) => i <= E).map((i) => billed[i]));
  const rest = sumForecast(Math.max(monthStart, E + 1), monthEnd, true);
  const month = { mid: mtdComplete + rest.mid, lo: mtdComplete + rest.lo, hi: mtdComplete + rest.hi };
  const prevKey = new Date(Date.UTC(firstOfMonth.getUTCFullYear(), firstOfMonth.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const prevIdx = range(0, N - 1).filter((i) => inMonth(i, prevKey));
  const prevFull = prevIdx.length > 0 && raw.days[0] <= `${prevKey}-01`;
  const completeDaysThisMonth = monthIdx.filter((i) => i <= E).length;
  const lastMonth = prevFull ? sum(prevIdx.map((i) => billed[i])) : null;
  const lastMonthToDate = prevFull ? sum(prevIdx.slice(0, completeDaysThisMonth).map((i) => billed[i])) : null;
  const runRate = mean(range(Math.max(0, E - 6), E).map((i) => totals[i]));
  const runRatePrev = mean(range(Math.max(0, E - 13), E - 7).map((i) => totals[i]));
  const trendMonthly = level > 0 ? (slope * 30) / level : 0;
  const monthName = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" });

  // ── 7. Items (resources in a group, groups in a subscription).
  const span = (a: number, b: number) => range(Math.max(0, a), Math.max(0, b));
  const total30All = sum(span(E - 29, E).map((i) => billed[i]));
  const items: ItemStat[] = raw.items.map((it) => {
    const d = it.daily;
    const total30 = sum(span(E - 29, E).map((i) => d[i] ?? 0));
    const avg7 = mean(span(E - 6, E).map((i) => d[i] ?? 0));
    const avgBase = mean(span(E - 34, E - 7).map((i) => d[i] ?? 0));
    const firstIdx = d.findIndex((v) => v > 0.0001);
    let lastIdx = -1;
    for (let i = E; i >= 0; i--) if ((d[i] ?? 0) > 0.0001) { lastIdx = i; break; }
    const baseDays = span(E - 34, E - 7);
    const activeBase = baseDays.filter((i) => (d[i] ?? 0) > 0.0001).length;
    const fam = members.get(it.key) ?? null;
    const inv = isRg && !fam ? invById.get(it.key) : undefined;
    const type = isRg ? inv?.type ?? typeOfId(fam ? fam[0] : it.key) : null;
    return {
      key: it.key, name: nameOf(it.key), type, total30, avg7, avgBase,
      deltaMonthly: (avg7 - avgBase) * MONTH, deltaPct: avgBase > 0 ? avg7 / avgBase - 1 : null,
      share: total30All > 0 ? total30 / total30All : 0,
      spark: span(E - 55, E).map((i) => d[i] ?? 0),
      firstSeen: firstIdx >= 0 ? raw.days[firstIdx] : null,
      isNew: firstIdx > 0 && firstIdx >= E - 20,
      stoppedOn: lastIdx >= 0 && lastIdx < E - 2 && activeBase >= baseDays.length * 0.5 && avgBase > 0 ? raw.days[lastIdx + 1] : null,
      deleted: isRg && !fam && raw.inventory.length > 0 && !inv && total30 > 0,
      gone: avg7 < 0.005 && avgBase >= 0.005,
      env: opts.envs?.get(it.key) ?? (isRg ? envOfResource(inv, raw.rg, opts.subName) : (() => { const e = envOf(it.key); return e !== "unknown" ? e : envOfSub(opts.subName); })()),
      inv, daily: d, members: fam,
      // Lump sums once a month: "change", "new" and "stopped" would only describe billing dates.
      ...(it.key === PURCHASES ? { deltaMonthly: 0, deltaPct: null, isNew: false, stoppedOn: null, gone: false, env: "unknown" as Env } : {}),
    };
  }).sort((a, b) => b.total30 - a.total30);

  // Chart stacks: the five biggest items over the window (four, plus purchases, when there are any), the
  // rest as "Other".
  const hasPurchases = P.some((v) => Math.abs(v) > 0.01);
  const top = [...items.filter((i) => i.total30 > 0 && i.key !== PURCHASES).slice(0, hasPurchases ? 4 : 5), ...(hasPurchases ? items.filter((i) => i.key === PURCHASES) : [])];
  // When only one item is left over, "Everything else" is that item, so name it.
  const leftover = items.filter((i) => i.total30 > 0 && !top.includes(i));
  const stackKeys = [...top.map((t) => ({ key: t.key, name: t.name })), { key: "__other", name: leftover.length === 1 ? leftover[0].name : "Everything else" }];
  const topIdx = top.map((t) => raw.items.findIndex((x) => x.key === t.key));
  const anomalyAt = new Map(anomalies.map((a) => [a.index, a]));
  const days: DayPoint[] = raw.days.map((date, i) => {
    const parts = topIdx.map((k) => raw.items[k].daily[i] ?? 0);
    return { date, total: billed[i], state: state[i], stack: [...parts, Math.max(0, billed[i] - sum(parts))], anomaly: anomalyAt.get(i) };
  });

  // ── 8. Meters: fixed or usage-driven, growth, unit price.
  const usageByMeter = new Map<string, { cost: number; qty: number; res: Map<string, number> }>();
  const usageByRes = new Map<string, { cost: number; rows: CostRaw["usage"] }>();
  for (const u of raw.usage) {
    const m = usageByMeter.get(u.meter) ?? { cost: 0, qty: 0, res: new Map() };
    m.cost += u.cost; m.qty += u.quantity; m.res.set(u.resourceId, (m.res.get(u.resourceId) ?? 0) + u.cost);
    usageByMeter.set(u.meter, m);
    const r = usageByRes.get(u.resourceId) ?? { cost: 0, rows: [] };
    r.cost += u.cost; r.rows.push(u);
    usageByRes.set(u.resourceId, r);
  }
  const mFrom = Math.max(raw.meterFrom, 0);
  const meters: MeterStat[] = raw.meters.map((m) => {
    const win = span(Math.max(mFrom, E - 27), E);
    const firstActive = win.find((i) => m.daily[i] > 0.0001);
    const active = firstActive === undefined ? [] : win.filter((i) => i >= firstActive).map((i) => m.daily[i]);
    const avg = mean(active);
    const cv = avg > 0 ? Math.sqrt(mean(active.map((v) => (v - avg) ** 2))) / avg : 0;
    const nonzero = active.filter((v) => v > 0.0001).length / (active.length || 1);
    const usageHint = USAGE_HINT.test(m.meter), fixedHint = FIXED_HINT.test(m.meter) && !usageHint;
    const kind: "fixed" | "usage" = cv < 0.06 && nonzero > 0.85 ? (usageHint && cv > 0.02 ? "usage" : "fixed") : cv >= 0.2 ? "usage" : fixedHint ? "fixed" : usageHint ? "usage" : cv < 0.12 ? "fixed" : "usage";
    // Growth from 7-day sums, which cancels the weekday pattern.
    const roll = span(mFrom + 6, E).map((i) => ({ i, v: sum(range(i - 6, i).map((k) => m.daily[k] ?? 0)) }));
    let growthMonthly: number | null = null;
    if (roll.length >= 14) {
      const recent = roll.slice(-28);
      const ts = theilSen(recent.map((p) => p.i), recent.map((p) => p.v));
      const lvl = recent[recent.length - 1].v;
      // A meter that started from almost nothing in the window is new, not growing.
      if (lvl > 0 && recent[0].v >= 0.3 * lvl) growthMonthly = (ts.slope * 30) / lvl;
    }
    const u = usageByMeter.get(m.meter);
    const unit = unitOf(m.meter, m.category);
    return {
      key: `${m.category}|${m.meter}`, category: m.category, meter: m.meter,
      total30: sum(span(E - 29, E).map((i) => m.daily[i] ?? 0)),
      avg7: mean(span(E - 6, E).map((i) => m.daily[i] ?? 0)),
      kind, cv, growthMonthly,
      quantity30: u ? u.qty : null, unit, unitPrice: u && u.qty > 0 ? u.cost / u.qty : null,
      resources: u ? [...u.res.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id, cost]) => ({ id, name: invById.get(id)?.name ?? nameOfId(id), cost })) : [],
      spark: span(mFrom, E).map((i) => m.daily[i] ?? 0),
    };
  }).filter((m) => m.total30 > 0.005).sort((a, b) => b.total30 - a.total30);
  const meterKind = new Map(meters.map((m) => [m.meter, m.kind]));

  // ── 9. Fixed vs usage-driven.
  let mix: Mix;
  if (meters.length) {
    const fx = meters.filter((m) => m.kind === "fixed");
    const us = meters.filter((m) => m.kind === "usage");
    mix = {
      fixed30: sum(fx.map((m) => m.total30)), usage30: sum(us.map((m) => m.total30)),
      fixedDaily: sum(fx.map((m) => m.avg7)), usageDaily: sum(us.map((m) => m.avg7)),
      capacityDaily: sum(fx.filter((m) => CAPACITY_CATEGORY.test(m.category)).map((m) => m.avg7)), byMeters: true,
    };
  } else {
    // Without meter data, classify the items themselves by how steady they are.
    const cvOf = (d: number[]) => { const w = span(E - 27, E).map((i) => d[i] ?? 0); const a = mean(w); return a > 0 ? Math.sqrt(mean(w.map((v) => (v - a) ** 2))) / a : 0; };
    const fx = items.filter((i) => i.key !== PURCHASES && cvOf(i.daily) < 0.1), us = items.filter((i) => i.key !== PURCHASES && cvOf(i.daily) >= 0.1);
    mix = { fixed30: sum(fx.map((i) => i.total30)), usage30: sum(us.map((i) => i.total30)), fixedDaily: sum(fx.map((i) => i.avg7)), usageDaily: sum(us.map((i) => i.avg7)), capacityDaily: 0, byMeters: false };
  }
  // Recurring purchases are a fixed cost: they don't move with traffic.
  if (recurring30) mix = { ...mix, fixed30: mix.fixed30 + recurring30, fixedDaily: mix.fixedDaily + recurring30 / MONTH };

  // ── 10. Elasticity: usage-driven cost against requests per day.
  let elasticity: Elasticity | null = null;
  if (raw.traffic) {
    const usageMeters = raw.meters.filter((m) => meterKind.get(m.meter) === "usage");
    const yOf = (i: number) => (usageMeters.length ? sum(usageMeters.map((m) => m.daily[i] ?? 0)) : totals[i]);
    const idx = span(mFrom, E).filter((i) => !spikeIdx.has(i) && (raw.traffic!.daily[i] ?? 0) > 0);
    if (idx.length >= 14) {
      const xs = idx.map((i) => raw.traffic!.daily[i]!), ys = idx.map(yOf);
      const ts = theilSen(xs, ys);
      const intercept = median(ys.map((y, k) => y - ts.slope * xs[k]));
      const r = pearson(xs, ys);
      const reqPerDay = mean(span(E - 6, E).map((i) => raw.traffic!.daily[i] ?? 0));
      elasticity = {
        reqPerDay, slope: ts.slope, intercept, costPerMillion: ts.slope * 1e6, r2: r * r, n: idx.length,
        strong: ts.slope > 0 && r * r >= 0.4, components: raw.traffic.components, source: raw.traffic.source,
        points: idx.map((i) => ({ x: raw.traffic!.daily[i]!, y: yOf(i), date: raw.days[i] })),
      };
    }
  }

  // ── 11. Savings.
  const recs = recommend({ raw, invById, usageByRes, meters, meterKind, items, isRg, subName: opts.subName, E, cur, subEnvs: opts.envs });

  // Per resource, savings can't add up to more than it costs; Advisor items for a resource Azimuth already
  // covers aren't counted twice.
  const left = new Map<string, number>();
  const covered = new Set<string>();
  let likely = 0, possible = 0, quick = 0;
  alternativesOnly(recs, cur);
  for (const r of [...recs].sort((a, b) => (a.source === b.source ? 0 : a.source === "Azimuth" ? -1 : 1))) {
    if (r.monthly == null || !r.counted) continue;
    // Advisor's reservation and savings-plan advice overlaps Azimuth's own commitment suggestion.
    const overlaps = r.resources.some((x) => covered.has(x.id)) || (r.kind === "commit" && recs.some((x) => x.source === "Azimuth" && x.kind === "commit" && x.monthly));
    if (r.source === "Azure Advisor" && overlaps) { r.counted = false; continue; }
    if (r.resources.length === 1 && r.kind !== "commit") {
      const id = r.resources[0].id;
      const cap = left.get(id) ?? (r.resources[0].monthly || r.monthly);
      r.monthly = Math.min(r.monthly, Math.max(0, cap));
      left.set(id, cap - r.monthly);
    }
    if (r.source === "Azimuth") r.resources.forEach((x) => covered.add(x.id));
    possible += r.monthly;
    if (r.confidence !== "low") likely += r.monthly;
    if (r.effort === "low" && r.confidence === "high") quick += r.monthly;
  }
  // Biggest first, weighted by how sure the estimate is; advice without a number goes last.
  const sure = { high: 1, medium: 0.75, low: 0.4 };
  // Savings quoted in another currency come after the counted ones, biggest first, then advice without a number.
  const sortKey = (r: Rec) => (r.monthly != null ? r.monthly * sure[r.confidence] * (r.counted ? 1 : 1e-3) : r.foreign ? r.foreign.monthly * 1e-6 : -1);
  recs.sort((a, b) => sortKey(b) - sortKey(a));

  const a: Analysis = {
    currency: cur, scopeLabel: opts.label ?? raw.rg ?? opts.subName ?? raw.subId, isRg, noun: opts.noun ?? (isRg ? "resource" : "resource group"), today, lastComplete: raw.days[E], settling,
    months: raw.months ?? 3, from: raw.days[0], raw, scopeEnv: opts.label ? "unknown" : isRg ? envOfResource(undefined, raw.rg, opts.subName) : envOfSub(opts.subName),
    days, stackKeys, forecast, weekdayFactors: factors, weekendEffect,
    kpi: {
      yesterday: billed[N - 2], yesterdayState: state[N - 2], runRate, runRatePrev, runRateChange: runRatePrev > 0 ? runRate / runRatePrev - 1 : null,
      mtd: sum(monthIdx.map((i) => billed[i])), mtdComplete, mtdDays: monthIdx.length, month, monthLabel: monthName(monthKey),
      lastMonth, lastMonthLabel: monthName(prevKey), lastMonthToDate,
      next30: sumForecast(N, N + 29), trendMonthly, trendSignificant: slopeLo > 0 || slopeHi < 0,
      annual: runRate * 365 + recurring30 * 12, total90: sum(billed.slice(0, E + 1)),
      recurringMonthly: recurring30, purchaseDays,
    },
    anomalies, shifts: shift ? [shift] : [], items, meters, mix, elasticity, recs,
    savings: { likely, possible, quick, count: recs.filter((r) => r.counted && r.monthly != null && r.monthly > 0).length },
    insights: [], warnings: raw.warnings,
  };
  a.insights = explain(a, spikes, m$);
  const monthly = runRate * MONTH;
  if (monthly > 0 && a.savings.likely >= 0.1 * monthly) {
    const top = a.recs.filter((r) => r.counted && r.monthly && r.confidence !== "low").slice(0, 3);
    a.insights.unshift({
      id: "savings", tone: "warn", weight: 100,
      title: `About ${pctText(a.savings.likely / monthly, false)} of this spend looks avoidable`,
      body: `${m$(a.savings.likely)} a month across ${a.savings.count} suggestion${a.savings.count === 1 ? "" : "s"}, starting with ${top.map((r) => `${r.title.charAt(0).toLowerCase()}${r.title.slice(1)} (${m$(r.monthly!)})`).join("; ")}.`,
      focus: "__savings",
    });
  }
  return a;
}

// ─── What happened, in sentences ──────────────────────────────────────────────
function explain(a: Analysis, spikes: Anomaly[], m$: (n: number) => string): Insight[] {
  const out: Insight[] = [];
  const k = a.kpi;
  const what = a.noun;

  if (k.month.mid > 0) {
    const vs = k.lastMonth ? k.month.mid / k.lastMonth - 1 : null;
    out.push({
      id: "month", tone: vs != null && vs > 0.1 ? "warn" : "info", weight: 50,
      title: `On track for ${m$(k.month.mid)} in ${k.monthLabel}`,
      body: `${m$(k.mtd)} so far. Likely between ${m$(k.month.lo)} and ${m$(k.month.hi)}${k.lastMonth ? `, ${vs! >= 0 ? "up" : "down"} ${pctText(Math.abs(vs!), false)} on ${k.lastMonthLabel} (${m$(k.lastMonth)})` : ""}.`,
    });
  }

  if (k.trendSignificant && Math.abs(k.trendMonthly) >= 0.03) {
    const up = k.trendMonthly > 0;
    const movers = a.items.filter((i) => (up ? i.deltaMonthly > 0 : i.deltaMonthly < 0)).sort((x, y) => Math.abs(y.deltaMonthly) - Math.abs(x.deltaMonthly)).slice(0, 2);
    const ahead = a.forecast[Math.min(a.forecast.length - 1, 59)]?.mid;
    out.push({
      id: "trend", tone: up ? "warn" : "good", weight: 80 + Math.abs(k.trendMonthly) * 100,
      title: `Spend is ${up ? "rising" : "falling"} about ${pctText(Math.abs(k.trendMonthly), false)} a month`,
      body: `The underlying daily cost${a.weekendEffect != null ? " (weekday pattern removed)" : ""} is ${m$(k.runRate)} now${ahead ? ` and heads for about ${m$(ahead)} in two months at this pace` : ""}.${movers.length ? ` Most of the change: ${movers.map((m) => `${m.name} (${money(m.deltaMonthly, a.currency, { sign: true })}/mo)`).join(", ")}.` : ""}`,
      focus: movers[0]?.key,
    });
  }

  for (const s of a.shifts) {
    const up = s.after > s.before;
    const d = s.drivers[0];
    out.push({
      id: `shift-${s.date}`, tone: up ? "warn" : "good", weight: 90, date: s.date, focus: d?.key,
      title: `Costs stepped ${up ? "up" : "down"} on ${shortDate(s.date)}: ${money((s.after - s.before), a.currency, { sign: true })} a day`,
      body: `From about ${m$(s.before)} to ${m$(s.after)} a day, ${money((s.after - s.before) * MONTH, a.currency, { sign: true })} a month.${s.drivers.length ? ` ${s.drivers.map((x) => `${x.name} ${money(x.delta, a.currency, { sign: true })}/day`).join(", ")}.` : ""} Forecasts use the new level only.`,
    });
  }

  for (const s of spikes.filter((x) => x.index >= a.days.length - 31).slice(-3).reverse()) {
    const d = s.drivers[0];
    out.push({
      id: `spike-${s.date}`, tone: s.kind === "spike" ? "bad" : "info", weight: 85, date: s.date, focus: d?.key,
      title: s.kind === "spike" ? `Spike on ${shortDate(s.date)}: ${m$(s.actual)} instead of about ${m$(s.expected)}` : `Unusually low on ${shortDate(s.date)}: ${m$(s.actual)} instead of about ${m$(s.expected)}`,
      body: d ? `${d.name} cost ${m$(d.actual)} that day against a usual ${m$(d.typical)}.${s.drivers[1] ? ` Also ${s.drivers[1].name} (${money(s.drivers[1].delta, a.currency, { sign: true })}).` : ""} Click the day in the chart for the full breakdown.` : "Click the day in the chart for the breakdown.",
    });
  }

  // Only what still exists and costs something worth a sentence; short-lived resources are grouped already.
  const floor = Math.max(0.05, 0.01 * k.runRate);
  const fresh = a.items.filter((i) => i.isNew && !i.deleted && !i.gone && i.avg7 >= floor).sort((x, y) => y.avg7 - x.avg7);
  if (fresh.length) {
    const total = sum(fresh.map((i) => i.avg7));
    out.push({
      id: "new", tone: total > 0.05 * k.runRate ? "warn" : "info", weight: 60 + (total / (k.runRate || 1)) * 100, focus: fresh[0].key,
      title: fresh.length === 1 ? `New: ${fresh[0].name}, ${m$(fresh[0].avg7)} a day` : `${fresh.length} new ${what}s, ${m$(total)} a day together`,
      body: `${fresh.slice(0, 3).map((i) => `${i.name} since ${shortDate(i.firstSeen!)} (${m$(i.avg7 * MONTH)}/mo)`).join(", ")}${fresh.length > 3 ? ` and ${fresh.length - 3} more` : ""}. Worth confirming these were meant to stay.`,
    });
  }

  for (const s of a.items.filter((i) => i.stoppedOn && i.avgBase >= Math.max(0.3, 0.02 * k.runRate)).slice(0, 2))
    out.push({ id: `stop-${s.key}`, tone: "good", weight: 40, focus: s.key, title: `${s.name} stopped costing on ${shortDate(s.stoppedOn!)}`, body: `It used to cost about ${m$(s.avgBase)} a day, ${m$(s.avgBase * MONTH)} a month.` });

  const fastest = a.meters.filter((m) => m.kind === "usage" && (m.growthMonthly ?? 0) >= 0.08 && m.total30 >= 0.04 * sum(a.meters.map((x) => x.total30))).sort((x, y) => (y.growthMonthly ?? 0) * y.total30 - (x.growthMonthly ?? 0) * x.total30)[0];
  if (fastest) {
    const in3 = fastest.avg7 * (1 + 3 * fastest.growthMonthly!); // the fit is a straight line, so extend it as one
    out.push({
      id: "grow-meter", tone: "warn", weight: 70 + fastest.growthMonthly! * 100,
      title: fastest.growthMonthly! >= 1 ? `${fastest.meter} more than doubled in the last month` : `${fastest.meter} is growing ${pctText(fastest.growthMonthly!, false)} a month`,
      body: `${fastest.category}${fastest.resources[0] ? ` on ${fastest.resources[0].name}` : ""}: ${m$(fastest.avg7)} a day now, about ${m$(in3)} a day in three months if it keeps growing at the same rate.`,
      focus: fastest.resources[0]?.id,
    });
  }

  if (a.elasticity?.strong) {
    const e = a.elasticity;
    out.push({
      id: "elastic", tone: "info", weight: 55,
      title: `Each extra million requests costs about ${money(e.costPerMillion, a.currency, { precise: true })}`,
      body: `Fitted on ${e.n} days of request counts from ${e.components.slice(0, 2).join(", ")}${e.components.length > 2 ? ` and ${e.components.length - 2} more` : ""} against usage-driven cost (R² ${e.r2.toFixed(2)}). At about ${compactNum(e.reqPerDay)} requests a day, that's ${m$(e.slope * e.reqPerDay)} of each day's cost.`,
    });
  }

  const total = a.mix.fixed30 + a.mix.usage30;
  if (total > 0) {
    const fixedShare = a.mix.fixed30 / total;
    const weekend = a.weekendEffect != null && Math.abs(a.weekendEffect) > 0.05;
    const body = fixedShare > 0.98
      ? "All of it is provisioned capacity (instances, vCores, units, disks): it costs the same at 3 a.m. as at peak, and only changes when you scale it. Traffic doesn't move it; schedules and smaller tiers do."
      : fixedShare < 0.02
        ? "All of it follows usage (operations, ingestion, executions, data transfer), so it rises and falls with traffic and data volume. Cutting what's sent or stored is the lever."
        : `${pctText(fixedShare, false)} is provisioned capacity (instances, vCores, units, disks) that costs the same at 3 a.m. and only changes when you scale it. ${pctText(1 - fixedShare, false)} follows usage (operations, ingestion, executions, data transfer).`;
    out.push({
      id: "mix", tone: "info", weight: 30, body,
      title: weekend ? `Weekends cost ${pctText(Math.abs(a.weekendEffect!), false)} ${a.weekendEffect! < 0 ? "less" : "more"} than weekdays` : fixedShare >= 0.6 ? `${pctText(fixedShare, false)} of spend is provisioned capacity` : `${pctText(1 - fixedShare, false)} of spend follows usage`,
    });
  }

  if (k.recurringMonthly > 0) {
    const doms = [...new Set(k.purchaseDays.map((d) => Number(d.slice(8, 10))))].sort((x, y) => x - y);
    const nth = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;
    const runMonthly = k.runRate * MONTH;
    out.push({
      id: "purchases", tone: "info", weight: 45, focus: PURCHASES, date: k.purchaseDays[k.purchaseDays.length - 1],
      title: `${m$(k.recurringMonthly)} a month is reservations and other purchases`,
      body: `Billed as lump sums on the ${doms.map(nth).join(", ").replace(/, ([^,]*)$/, " and $1")} of each month, ${pctText(k.recurringMonthly / (k.recurringMonthly + runMonthly), false)} of the bill. Reservations, savings plans and Marketplace subscriptions are prepaid capacity, so these days aren't spikes: they're kept out of anomaly detection and trends, and forecast on the same days next month. The resources they cover show little or no usage cost.`,
    });
  }

  const top3 = a.items.filter((i) => i.key !== PURCHASES).slice(0, 3);
  const top3share = sum(top3.map((i) => i.share));
  if (a.items.filter((i) => i.key !== PURCHASES).length > 5 && top3share >= 0.6)
    out.push({ id: "concentration", tone: "info", weight: 20, title: `${top3.length} ${what}s make up ${pctText(top3share, false)} of spend`, body: `${top3.map((i) => `${i.name} ${pctText(i.share, false)}`).join(", ")}. Savings anywhere else move the total very little.`, focus: top3[0]?.key });

  return out.sort((x, y) => y.weight - x.weight);
}
const compactNum = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : Math.round(n).toString());

// ─── Scaling scenarios ────────────────────────────────────────────────────────
// Daily cost if traffic were `k` times today's. Usage-driven cost scales with traffic (through the fitted
// cost per request when the fit is good); provisioned capacity stays flat until it has to be scaled out,
// so `high` also scales compute and capacity meters.
export function scenario(a: Analysis, k: number) {
  const e = a.elasticity?.strong ? a.elasticity : null;
  const usage = e ? Math.max(0, e.intercept + e.slope * e.reqPerDay * k) : a.mix.usageDaily * k;
  const low = a.mix.fixedDaily + usage;
  const high = a.mix.fixedDaily + a.mix.capacityDaily * (Math.max(1, k) - 1) + usage;
  return { low, high, usage, fixed: a.mix.fixedDaily };
}

// ─── Savings rules ────────────────────────────────────────────────────────────
type Ctx = {
  raw: CostRaw; invById: Map<string, InventoryItem>; usageByRes: Map<string, { cost: number; rows: CostRaw["usage"] }>;
  meters: MeterStat[]; meterKind: Map<string, "fixed" | "usage">; items: ItemStat[]; isRg: boolean; subName?: string; E: number; cur: string;
  subEnvs?: Map<string, Env>; // per subscription id, on the all-subscriptions page
};

function recommend(c: Ctx): Rec[] {
  const out: Rec[] = [];
  const m$ = (n: number) => money(n, c.cur);
  const monthlyOf = (id: string) => ((c.usageByRes.get(id)?.cost ?? c.items.find((i) => i.key === id)?.total30 ?? 0) * MONTH) / 30;
  const costWhere = (id: string, re: RegExp) => (sum((c.usageByRes.get(id)?.rows ?? []).filter((r) => re.test(r.meter)).map((r) => r.cost)) * MONTH) / 30;
  const env = (r: InventoryItem) => envOfResource(r, c.raw.rg, c.subName);
  const ref = (r: InventoryItem, monthly = monthlyOf(r.id)) => ({ id: r.id, name: r.name, monthly });
  const inv = c.raw.inventory;
  const ofType = (t: string) => inv.filter((r) => r.type === t);
  const push = (r: Omit<Rec, "source" | "counted"> & { source?: Rec["source"] }) => out.push({ source: "Azimuth", counted: true, ...r });
  const rgOf = (r: InventoryItem) => r.resourceGroup;

  // Waste: resources that do nothing.
  for (const d of ofType("microsoft.compute/disks").filter((d) => /unattached/i.test(d.diskState))) {
    const m = monthlyOf(d.id);
    push({ id: `disk-${d.id}`, kind: "waste", confidence: "high", effort: "low", monthly: m || null, resources: [ref(d, m)],
      title: `Delete unattached disk ${d.name}`,
      detail: `A ${d.diskSizeGB ?? "?"} GB ${d.skuName.replace("_", " ")} disk that no VM uses. Managed disks bill for their full provisioned size whether anything reads them or not.`,
      action: "If you might need the data, take a snapshot first (billed only for used GB, on cheaper storage), then delete the disk.",
      command: `az disk delete -g ${rgOf(d)} -n ${d.name}` });
  }
  for (const ip of ofType("microsoft.network/publicipaddresses").filter((p) => !p.ipConfig && !p.natGateway)) {
    const m = monthlyOf(ip.id);
    push({ id: `ip-${ip.id}`, kind: "waste", confidence: "high", effort: "low", monthly: m || null, resources: [ref(ip, m)],
      title: `Release unused public IP ${ip.name}`,
      detail: `Not attached to any network interface, load balancer or NAT gateway. ${ip.skuName || "Standard"} public IPs are billed by the hour regardless.`,
      action: "Check nothing (DNS records, firewall allow-lists) still points at the address, then delete it.",
      command: `az network public-ip delete -g ${rgOf(ip)} -n ${ip.name}` });
  }
  for (const vm of ofType("microsoft.compute/virtualmachines").filter((v) => /powerstate\/stopped$/i.test(v.power))) {
    const m = monthlyOf(vm.id);
    push({ id: `vmstop-${vm.id}`, kind: "waste", confidence: "high", effort: "low", monthly: m || null, resources: [ref(vm, m)],
      title: `Deallocate ${vm.name}: it's stopped but still billed`,
      detail: `Stopped from inside the OS (or with “stop” instead of “deallocate”), so Azure keeps the ${vm.vmSize.replace(/^Standard_/, "")} reserved and bills it by the hour.`,
      action: "Deallocate it. Its disks and configuration stay; it just stops paying for compute.",
      command: `az vm deallocate -g ${rgOf(vm)} -n ${vm.name}` });
  }
  for (const p of ofType("microsoft.web/serverfarms").filter((p) => p.sites === 0 && !/free|dynamic|flex|shared/i.test(p.skuTier))) {
    const m = monthlyOf(p.id);
    push({ id: `plan-${p.id}`, kind: "waste", confidence: "high", effort: "low", monthly: m || null, resources: [ref(p, m)],
      title: `Delete empty App Service plan ${p.name}`,
      detail: `No apps run on it, but a ${p.skuName} plan bills for its ${p.skuCapacity ?? 1} instance${(p.skuCapacity ?? 1) === 1 ? "" : "s"} around the clock.`,
      action: "Delete the plan, or move an app onto it if one is waiting.",
      command: `az appservice plan delete -g ${rgOf(p)} -n ${p.name}` });
  }
  for (const s of ofType("microsoft.compute/snapshots").filter((s) => s.created && Date.now() - Date.parse(s.created) > 90 * DAY_MS)) {
    const m = monthlyOf(s.id);
    if (m < 0.5) continue;
    push({ id: `snap-${s.id}`, kind: "waste", confidence: "medium", effort: "low", monthly: m, resources: [ref(s, m)],
      title: `Review old snapshot ${s.name}`,
      detail: `Taken ${new Date(s.created).toLocaleDateString()}, more than 90 days ago. Snapshots are often left behind after a migration or a one-off backup.`,
      action: "If Azure Backup or a newer snapshot covers it, delete it.",
      command: `az snapshot delete -g ${rgOf(s)} -n ${s.name}` });
  }

  // Non-production: pay for it only while people use it, and on smaller tiers.
  const schedules = ofType("microsoft.devtestlab/schedules");
  for (const vm of ofType("microsoft.compute/virtualmachines").filter((v) => env(v) === "nonprod" && /running/i.test(v.power))) {
    const m = monthlyOf(vm.id);
    if (m < 5) continue;
    // An enabled auto-shutdown already does this; a disabled one only needs switching back on.
    const sched = schedules.find((x) => x.schedTarget === vm.id);
    if (sched && /enabled/i.test(sched.schedStatus)) continue;
    const at = sched?.schedTime ? `${sched.schedTime.slice(0, 2)}:${sched.schedTime.slice(2)}` : null;
    push({ id: `vmsched-${vm.id}`, kind: "schedule", confidence: "medium", effort: "low", monthly: m * 0.6, resources: [ref(vm, m)],
      title: sched ? `Re-enable auto-shutdown on ${vm.name}` : `Shut ${vm.name} down outside working hours`,
      detail: `A non-production ${vm.vmSize.replace(/^Standard_/, "")} running around the clock${sched ? `. It has an auto-shutdown schedule${at ? ` at ${at}` : ""}, but it's disabled` : ""}. Running it 12 hours on weekdays only is 36% of the week, so roughly 60% of its compute cost goes away.`,
      action: sched ? "Turn the schedule back on (VM › Operations › Auto-shutdown), and start the VM in the morning from a pipeline or Start/Stop VMs v2." : "Turn on Auto-shutdown (VM › Operations › Auto-shutdown) for evenings, and use Start/Stop VMs v2 or a scheduled pipeline to start it in the morning.",
      command: `az vm auto-shutdown -g ${rgOf(vm)} -n ${vm.name} --time ${sched?.schedTime || "1900"}` });
  }
  for (const p of ofType("microsoft.web/serverfarms").filter((p) => env(p) === "nonprod" && (p.sites ?? 1) > 0 && /premium|isolated/i.test(p.skuTier))) {
    const m = monthlyOf(p.id);
    if (m < 5) continue;
    const elastic = /elastic/i.test(p.skuTier);
    // P0v3 is already the smallest Premium size, so the step down to Basic saves less.
    const factor = elastic ? 0.7 : /p0v3/i.test(p.skuName) ? 0.35 : 0.5;
    push({ id: `plantier-${p.id}`, kind: "rightsize", confidence: elastic ? "low" : "medium", effort: "medium", monthly: m * factor, resources: [ref(p, m)],
      title: elastic ? `Move ${p.name} off Functions Premium` : `Drop ${p.name} to a Basic or Standard tier`,
      detail: elastic
        ? `A non-production Elastic Premium (${p.skuName}) plan keeps at least one instance warm all the time. Flex Consumption bills per execution and scales to zero.`
        : `A non-production plan on ${p.skuTier} (${p.skuName} × ${p.skuCapacity ?? 1}) running ${p.sites ?? "?"} app${p.sites === 1 ? "" : "s"}. Development rarely needs premium compute; Basic or Standard sizes cost noticeably less${(p.sites ?? 0) > 6 ? ", though with this many apps pick B2/B3 or S2 rather than the smallest size" : ""}.`,
      action: elastic ? "Create a Flex Consumption app and redeploy; check VNet and always-ready needs first." : "Scale up/down the plan in the portal (App Service plan › Scale up). It's a restart, not a redeploy.",
      command: elastic ? undefined : `az appservice plan update -g ${rgOf(p)} -n ${p.name} --sku B2` });
  }
  for (const db of ofType("microsoft.sql/servers/databases").filter((d) => env(d) === "nonprod" && !/serverless/i.test(d.kind) && /generalpurpose|businesscritical|hyperscale/i.test(d.skuTier))) {
    const m = monthlyOf(db.id);
    if (m < 5) continue;
    push({ id: `sqlsl-${db.id}`, kind: "rightsize", confidence: "medium", effort: "medium", monthly: m * 0.5, resources: [ref(db, m)],
      title: `Make ${db.name} serverless`,
      detail: `A non-production ${db.skuTier} database with ${db.skuCapacity ?? "?"} provisioned vCores, billed every hour. Serverless bills per second of use and auto-pauses when idle, so you pay mostly for storage overnight and at weekends.`,
      action: "Change the compute tier to Serverless with an auto-pause delay of about an hour (Database › Compute + storage).",
      command: `az sql db update -g ${rgOf(db)} -s ${db.id.split("/servers/")[1]?.split("/")[0]} -n ${db.name.split("/").pop()} --compute-model Serverless --auto-pause-delay 60` });
  }
  // AKS bills its nodes in a separate node resource group (MC_<group>_<cluster>_<region>). A non-production
  // cluster whose user pools can't reach zero nodes pays for them all night; stopping it off-hours fixes that.
  // Pools that already autoscale to zero are left to the weekend check below.
  for (const k of ofType("microsoft.containerservice/managedclusters").filter((k) => env(k) === "nonprod" && !/stopped/i.test(k.power))) {
    const pinned = (k.pools ?? []).filter((p) => !/system/i.test(p.mode) && (!p.autoscale || (p.min ?? 0) > 0));
    if (k.pools && !pinned.length) continue;
    const nodeRg = (k.nodeRg ?? `mc_${k.resourceGroup}_${k.name}_${k.location}`).toLowerCase();
    const nodes = c.isRg ? null : c.items.find((i) => i.key === nodeRg);
    const m = nodes ? (nodes.total30 * MONTH) / 30 : null;
    if (m != null && m < 10) continue;
    push({ id: `aks-${k.id}`, kind: "schedule", confidence: m != null ? "medium" : "low", effort: "medium", monthly: m != null ? m * 0.5 : null, resources: [ref(k, m ?? 0)],
      title: `Stop ${k.name} outside working hours`,
      detail: `A non-production AKS cluster${pinned.length ? ` whose ${pinned.map((p) => `${p.name} pool ${p.autoscale ? `keeps at least ${p.min} node${p.min === 1 ? "" : "s"}` : `has autoscaling off (${p.count ?? "?"} nodes)`}`).join(" and ")}` : ""}. Its node VMs are billed in ${nodeRg}${m != null ? `, ${m$(m)} a month` : " (open the whole subscription to see what they cost)"}. Stopping the cluster on evenings and weekends stops every node; configuration is kept.`,
      action: pinned.length ? `Let ${pinned.map((p) => p.name).join(" and ")} autoscale down to 0 nodes, or schedule az aks stop / az aks start from a pipeline or Automation runbook.` : "Schedule az aks stop / az aks start from a pipeline or Automation runbook.",
      command: pinned[0] ? `az aks nodepool update -g ${rgOf(k)} --cluster-name ${k.name} -n ${pinned[0].name} --update-cluster-autoscaler --min-count 0 --max-count ${Math.max(pinned[0].max ?? 3, 1)}` : `az aks stop -g ${rgOf(k)} -n ${k.name}` });
  }

  // Weekends in non-production: compute that should follow the working week but keeps running at weekends.
  // Scale sets (AKS node pools, build agents) in a resource group; AKS node resource groups in a subscription.
  const weekendIdx = range(Math.max(0, c.E - 55), c.E).filter((i) => [0, 6].includes(weekday(c.raw.days[i])));
  const weekdayIdx = range(Math.max(0, c.E - 55), c.E).filter((i) => ![0, 6].includes(weekday(c.raw.days[i])));
  const candidates = c.isRg
    // An AKS system pool has to stay up, so it's not a candidate.
    ? c.items.filter((i) => i.type === "microsoft.compute/virtualmachinescalesets" && i.env === "nonprod" && !i.gone && !/(^|-)system(-|$)|aks-system/i.test(i.name))
    : c.items.filter((i) => /^mc_/.test(i.key) && i.env === "nonprod");
  for (const it of candidates) {
    if (weekendIdx.length < 4) break;
    let we = mean(weekendIdx.map((i) => it.daily[i] ?? 0));
    const wd = mean(weekdayIdx.map((i) => it.daily[i] ?? 0));
    // In a subscription the item is the whole node group, so leave out what's fixed in it (system pool,
    // load balancer, IPs) and count only what varies.
    if (!c.isRg) {
      const rows = [...c.usageByRes.entries()].filter(([id]) => id.split("/")[4] === it.key).flatMap(([, r]) => r.rows);
      we -= sum(rows.filter((r) => c.meterKind.get(r.meter) === "fixed").map((r) => r.cost)) / 30;
    }
    if (we < 0.5 || we < 0.3 * wd) continue;
    const vmMeters = new Set(c.meters.filter((m) => /virtual machines/i.test(m.category)).map((m) => m.meter));
    const vmRow = (c.usageByRes.get(it.key)?.rows ?? []).filter((r) => vmMeters.has(r.meter) && r.quantity > 0).sort((a, b) => b.cost - a.cost)[0];
    const perHour = vmRow ? vmRow.cost / vmRow.quantity : null;
    const hours = perHour ? we / perHour : null;
    const m = we * 2 * 4.35 * 0.8;
    push({ id: `weekend-${it.key}`, kind: "schedule", confidence: c.isRg ? "medium" : "low", effort: "medium", monthly: m, resources: [{ id: it.key, name: it.name, monthly: (it.total30 * MONTH) / 30 }],
      title: `${it.name} keeps running at weekends`,
      detail: `Over the last 8 weeks ${c.isRg ? "it cost" : "its varying part cost"} ${m$(we)} on an average Saturday or Sunday against ${m$(wd)}${c.isRg ? "" : " for the whole group"} on a weekday${hours ? `: about ${hours.toFixed(0)} ${vmRow!.meter} node-hours a day while nobody is working` : ""}. In a non-production environment that's usually capacity the autoscaler couldn't, or wasn't allowed to, remove.`,
      action: c.isRg
        ? "Check why nodes stay up: the pool's minimum count, pods that block scale-down (local storage, PodDisruptionBudgets, cluster-autoscaler.kubernetes.io/safe-to-evict: false), runner controllers with a minimum number of runners, and scheduled jobs. Shortening the autoscaler's scale-down-unneeded-time (10 minutes by default) also helps."
        : "Open this resource group to see which scale set keeps running, then check its pool's minimum count and what blocks scale-down." });
  }

  // Premium SSD disks on short-lived nodes (AKS pools, scale sets) in non-production. Ephemeral OS disks use
  // the VM's local storage at no extra cost; Standard SSD is about half the price.
  const nodeDisks = (c.raw.usage ?? []).filter((u) => /^P\d+ (LRS|ZRS) Disk/i.test(u.meter) && !c.invById.has(u.resourceId) && envOf(u.resourceId.split("/")[4]) === "nonprod");
  const nodeDisk30 = (sum(nodeDisks.map((u) => u.cost)) * MONTH) / 30;
  if (nodeDisk30 >= 5)
    push({ id: "node-disks", kind: "rightsize", confidence: "medium", effort: "medium", monthly: nodeDisk30 * 0.7, resources: [],
      title: "Use ephemeral OS disks for non-production node pools",
      detail: `${m$(nodeDisk30)} a month goes on Premium SSD disks for ${new Set(nodeDisks.map((u) => u.resourceId)).size} short-lived node or scale-set disks that no longer exist. Each new node gets a fresh Premium disk billed for its whole provisioned size.`,
      action: "Create node pools with ephemeral OS disks (--node-osdisk-type Ephemeral), which live on the VM's local storage and cost nothing extra, or with Standard SSD. Node pools can't change disk type in place, so add a new pool and remove the old one.",
      command: "az aks nodepool add -g <group> --cluster-name <cluster> -n <pool> --node-osdisk-type Ephemeral --node-vm-size <size> --enable-cluster-autoscaler --min-count 0 --max-count <n>" });

  for (const db of ofType("microsoft.documentdb/databaseaccounts").filter((d) => env(d) === "nonprod" && !d.serverless)) {
    const ru = costWhere(db.id, /ru\/s|request units|throughput/i);
    if (ru < 10) continue;
    push({ id: `cosmos-${db.id}`, kind: "rightsize", confidence: "medium", effort: "high", monthly: ru * 0.6, resources: [ref(db)],
      title: `Use serverless (or a lower throughput) for ${db.name}`,
      detail: `A non-production Cosmos DB account paying ${m$(ru)} a month for provisioned throughput (RU/s), which bills every hour whether or not anything queries it. Serverless bills per request, which is usually far cheaper for development traffic.`,
      action: "Serverless needs a new account: create one, copy the data (or seed it) and repoint development. Without migrating, drop each container or database to the minimum 400 RU/s, or share throughput at database level." });
  }
  const premiumNonprod: [string, (r: InventoryItem) => boolean, string, number, string][] = [
    ["microsoft.servicebus/namespaces", (r) => /premium/i.test(r.skuTier || r.skuName), "Service Bus Standard", 0.9, "Standard has the same queues, topics and filters for development; Premium's dedicated messaging units are a production feature."],
    ["microsoft.eventhub/namespaces", (r) => /premium|dedicated/i.test(r.skuTier || r.skuName), "Event Hubs Standard", 0.8, "Standard throughput units cover development traffic."],
    ["microsoft.containerregistry/registries", (r) => /premium/i.test(r.skuTier || r.skuName), "the Standard tier", 0.6, "Premium adds geo-replication and private links that development rarely needs."],
    ["microsoft.cache/redis", (r) => /premium|enterprise/i.test(r.psku || r.skuName), "Standard C1", 0.6, "Premium adds clustering and persistence; Standard is enough to develop against."],
    ["microsoft.apimanagement/service", (r) => /premium|standard/i.test(r.skuName), "the Developer tier", 0.85, "The Developer tier has the same features without an SLA, which is what it's for."],
  ];
  for (const [type, test, to, factor, why] of premiumNonprod)
    for (const r of ofType(type).filter((r) => env(r) === "nonprod" && test(r))) {
      const m = monthlyOf(r.id);
      if (m < 5) continue;
      push({ id: `tier-${r.id}`, kind: "rightsize", confidence: "medium", effort: "medium", monthly: m * factor, resources: [ref(r, m)],
        title: `Move ${r.name} to ${to}`, detail: `A non-production ${typeLabel(type)} on ${r.skuTier || r.psku || r.skuName}. ${why}`,
        action: `Create the ${to} replacement, point development at it, and delete this one. Some tiers can't be changed in place.` });
    }
  for (const d of ofType("microsoft.compute/disks").filter((d) => env(d) === "nonprod" && /premium/i.test(d.skuName) && !/unattached/i.test(d.diskState))) {
    const m = monthlyOf(d.id);
    if (m < 5) continue;
    push({ id: `disksku-${d.id}`, kind: "rightsize", confidence: "medium", effort: "medium", monthly: m * 0.45, resources: [ref(d, m)],
      title: `Use Standard SSD for ${d.name}`, detail: `Premium SSD on a non-production disk. Standard SSD of the same size costs a bit over half and is fine for development workloads.`,
      action: "Deallocate the VM, change the disk's SKU to StandardSSD_LRS, and start it again.",
      command: `az disk update -g ${rgOf(d)} -n ${d.name} --sku StandardSSD_LRS` });
  }
  for (const s of ofType("microsoft.storage/storageaccounts")) {
    const stored = costWhere(s.id, /data stored/i);
    if (env(s) === "nonprod" && /grs|gzrs/i.test(s.skuName)) {
      const m = stored * 0.5 + costWhere(s.id, /geo-?replication/i);
      if (m >= 1) push({ id: `lrs-${s.id}`, kind: "rightsize", confidence: "medium", effort: "low", monthly: m, resources: [ref(s)],
        title: `Switch ${s.name} to locally redundant storage`, detail: `A non-production account on ${s.skuName.replace("Standard_", "")}, which copies every byte to a second region. LRS stores about half as much and skips geo-replication traffic.`,
        action: "Change Redundancy to LRS (Storage account › Data management › Redundancy).",
        command: `az storage account update -g ${rgOf(s)} -n ${s.name} --sku Standard_LRS` });
    }
    const hot = costWhere(s.id, /hot.*data stored/i);
    const reads = costWhere(s.id, /read operations/i);
    if (/hot/i.test(s.accessTier) && hot >= 10 && reads < 0.05 * hot)
      push({ id: `cool-${s.id}`, kind: "config", confidence: "low", effort: "low", monthly: hot * 0.4, resources: [ref(s)],
        title: `Move rarely read data in ${s.name} to Cool`, detail: `${m$(hot)} a month on Hot capacity, but only ${m$(reads)} a month on reads, so most of the data is seldom touched. Cool costs roughly half per GB stored (reads cost more).`,
        action: "Add a lifecycle management rule: move blobs to Cool after 30 days without modification, and to Cold or Archive after 90–180." });
  }

  // Commitment: steady production compute that has cost the same every day for at least a month.
  const COMMITTABLE = /virtualmachines$|virtualmachinescalesets|servers\/databases|elasticpools|serverfarms|redis|documentdb|managedclusters|flexibleservers|managedinstances/;
  const steady = inv.filter((r) => COMMITTABLE.test(r.type) && env(r) !== "nonprod" && !/powerstate\/(stopped|deallocated)/i.test(r.power) && !(r.type === "microsoft.web/serverfarms" && /free|dynamic|flex|basic|shared|elastic/i.test(r.skuTier)))
    .map((r) => {
      const rows = c.usageByRes.get(r.id)?.rows ?? [];
      const total = sum(rows.map((x) => x.cost));
      const fixed = sum(rows.filter((x) => c.meterKind.get(x.meter) === "fixed").map((x) => x.cost));
      const item = c.items.find((i) => i.key === r.id);
      const old = item ? !item.isNew && item.firstSeen != null && item.firstSeen <= c.raw.days[Math.max(0, c.E - 29)] : true;
      return { r, monthly: (fixed * MONTH) / 30, ok: total > 0 && fixed / total >= 0.8 && old };
    })
    .filter((x) => x.ok && x.monthly >= 10);
  const committable = sum(steady.map((x) => x.monthly));
  // Capacity a reservation already covers is billed at zero, so what's left here is still pay-as-you-go.
  const bought = sum((c.raw.items.find((i) => i.key === PURCHASES)?.daily ?? []).slice(Math.max(0, c.E - 30), c.E + 1));
  if (committable >= 50)
    push({ id: "commit", kind: "commit", confidence: "medium", effort: "medium", monthly: committable * 0.25, resources: steady.map((x) => ref(x.r, x.monthly)),
      title: bought > 1 ? "Cover the rest of the steady compute with a savings plan or reservation" : "Commit to a 1-year savings plan or reservation for steady compute",
      detail: `${steady.length} production resource${steady.length === 1 ? "" : "s"} (${steady.slice(0, 3).map((x) => x.r.name).join(", ")}${steady.length > 3 ? "…" : ""}) cost the same every day: ${m$(committable)} a month of capacity that isn't going away${bought > 1 ? `, still billed at pay-as-you-go rates. This subscription already buys ${m$(bought)} a month of reservations or other commitments; usage they cover is billed at zero, so it isn't counted here` : ""}. A 1-year Azure savings plan for compute or a reservation typically saves 20–40% on that (3-year terms save more); the estimate uses 25%.`,
      action: "Compare options in the portal under Reservations and Savings plans (both show a personalised recommendation). Commit only for capacity you'll keep for the whole term." });

  // Monitoring: ingestion and retention are the classic runaway cost.
  const LOGS = /log analytics|azure monitor|application insights|sentinel/i;
  const scopeTotal = sum(c.meters.map((m) => m.total30)) || sum(c.items.map((i) => i.total30));
  const ingest = c.meters.filter((m) => LOGS.test(m.category) && /ingestion/i.test(m.meter));
  const ingest30 = (sum(ingest.map((m) => m.total30)) * MONTH) / 30;
  const workspaces = ofType("microsoft.operationalinsights/workspaces");
  if (ingest30 >= 20 && ingest30 >= 0.08 * scopeTotal) {
    const unsampled = ofType("microsoft.insights/components").filter((x) => x.sampling == null || x.sampling >= 100);
    if (unsampled.length)
      push({ id: "sampling", kind: "config", confidence: "low", effort: "low", monthly: ingest30 * 0.25, resources: unsampled.map((x) => ref(x, 0)),
        title: "Sample Application Insights telemetry",
        detail: `Log ingestion costs ${m$(ingest30)} a month here, and ${unsampled.map((x) => x.name).join(", ")} keep${unsampled.length === 1 ? "s" : ""} 100% of what's sent (Azimuth can see ingestion sampling, not sampling in your SDK). Sampling keeps counts statistically correct while storing a fraction of requests, dependencies and traces. The estimate assumes a quarter of ingestion goes.`,
        action: "Enable sampling in the SDK or OpenTelemetry distro (for example a 25% fixed rate or adaptive sampling), or set ingestion sampling on the resource (Usage and estimated costs › Data sampling)." });
    const gbPerDay = sum(ingest.map((m) => (m.unit === "GB" ? m.quantity30 ?? 0 : 0))) / 30;
    const payg = workspaces.filter((w) => /pergb/i.test(w.psku));
    if (gbPerDay >= 100 && payg.length)
      push({ id: "commit-tier", kind: "commit", confidence: "medium", effort: "low", monthly: ingest30 * 0.15, resources: payg.map((w) => ref(w)),
        title: `Use a commitment tier: about ${Math.round(gbPerDay)} GB a day is ingested`,
        detail: "At 100 GB a day or more, a Log Analytics commitment tier costs noticeably less per GB than pay-as-you-go (about 15% at the 100 GB tier, more at higher tiers). Overage is billed at the tier's rate.",
        action: "Workspace › Usage and estimated costs › Pricing tier. Pick the tier just below your typical daily volume; you can move up any time and down after 31 days." });
    if (ingest30 >= 0.2 * scopeTotal)
      push({ id: "basic-logs", kind: "config", confidence: "low", effort: "medium", monthly: null, resources: workspaces.map((w) => ref(w)),
        title: "Find the noisiest tables and move them to Basic logs or stop sending them",
        detail: `Ingestion is ${pctText(ingest30 / (scopeTotal * MONTH / 30), false)} of this scope's cost. Usually one or two tables (verbose traces, container logs, diagnostics) make up most of it. Basic and Auxiliary logs cost a fraction per GB for data you only search occasionally.`,
        action: "Run this in the workspace to see which tables to cut or move.",
        command: "Usage | where TimeGenerated > ago(30d) | where IsBillable | summarize GB = round(sum(Quantity) / 1024, 1) by DataType | top 10 by GB" });
    for (const w of workspaces.filter((w) => env(w) === "nonprod" && (w.dailyCapGb == null || w.dailyCapGb < 0)))
      push({ id: `cap-${w.id}`, kind: "config", confidence: "medium", effort: "low", monthly: null, resources: [ref(w)],
        title: `Set a daily cap on ${w.name}`, detail: "A non-production workspace with no daily ingestion cap. One chatty debug log level can multiply its bill overnight; a cap turns that into missing logs instead of an invoice.",
        action: "Workspace › Usage and estimated costs › Daily cap. Set it a little above a normal day." });
  }
  const retention = c.meters.filter((m) => LOGS.test(m.category) && /retention/i.test(m.meter));
  const ret30 = (sum(retention.map((m) => m.total30)) * MONTH) / 30;
  if (ret30 >= 10) {
    const long = workspaces.filter((w) => (w.retention ?? 0) > 90);
    push({ id: "retention", kind: "config", confidence: "medium", effort: "low", monthly: ret30 * 0.5, resources: (long.length ? long : workspaces).map((w) => ref(w)),
      title: "Shorten interactive log retention", detail: `${m$(ret30)} a month goes on keeping logs searchable beyond the included period${long.length ? ` (${long.map((w) => `${w.name}: ${w.retention} days`).join(", ")})` : ""}. Long-term (archive) retention costs a small fraction per GB for data you only need for audits.`,
      action: "Set interactive retention to 30–90 days and move the rest to long-term retention per table (Workspace › Tables › Manage table)." });
  }
  const egress = c.meters.filter((m) => /bandwidth/i.test(m.category) || /data transfer out|egress/i.test(m.meter));
  const egress30 = (sum(egress.map((m) => m.total30)) * MONTH) / 30;
  if (egress30 >= 20 && egress30 >= 0.08 * scopeTotal) {
    const ids = [...new Set(egress.flatMap((m) => m.resources.map((r) => r.id)))];
    push({ id: "egress", kind: "config", confidence: "low", effort: "high", monthly: null, resources: ids.map((id) => ({ id, name: c.invById.get(id)?.name ?? nameOfId(id), monthly: 0 })),
      title: "Cut outbound data transfer", detail: `${m$(egress30)} a month leaves Azure${ids.length ? `, mostly from ${ids.slice(0, 2).map((id) => c.invById.get(id)?.name ?? nameOfId(id)).join(" and ")}` : ""}. Data transfer is billed per GB, so it grows with traffic and payload size.`,
      action: "Put a CDN or Front Door with caching in front of static and downloadable content, compress responses, and keep chatty services in the same region." });
  }

  // Azure Advisor, as Azure states it. Savings are counted only in the billing currency. Advisor repeats
  // each reservation or savings-plan purchase once per term (1 or 3 years) and per lookback (7, 30 or 60
  // days of usage): alternatives, not additions. So per problem, resource, SKU and region one is kept, the
  // 1-year term over the lookback closest to 30 days (the cautious figure), with the 3-year saving noted.
  // Committing to capacity in a non-production subscription is the wrong advice, so it's left out there.
  const nonprodScope = envOfResource(undefined, c.raw.rg, c.subName) === "nonprod";
  type Merged = AdvisorRec & { n: number; terms: Set<string>; best3?: number | null };
  const advice = new Map<string, Merged>();
  const rank = (r: AdvisorRec) => (r.term === "P3Y" ? 100 : 0) + Math.abs((r.lookback ?? 30) - 30);
  for (const r of c.raw.advisor) {
    const subId = /\/subscriptions\/([^/]+)/i.exec(r.resourceId)?.[1]?.toLowerCase();
    const nonprodSub = !!subId && [...(c.subEnvs ?? [])].some(([k, e]) => k.toLowerCase() === subId && e === "nonprod");
    if ((nonprodScope || nonprodSub) && /reserv|savings plan/i.test(r.problem)) continue;
    const k = `${r.problem}|${r.resourceId}|${r.sku ?? ""}|${r.region ?? ""}`;
    const cur = advice.get(k);
    const three = r.term === "P3Y" ? r.annualSavings : null;
    if (!cur) { advice.set(k, { ...r, n: 1, terms: new Set(r.term ? [r.term] : []), best3: three }); continue; }
    cur.n++;
    if (r.term) cur.terms.add(r.term);
    if (three != null && three > (cur.best3 ?? 0)) cur.best3 = three;
    if (rank(r) < rank(cur)) Object.assign(cur, { id: r.id, annualSavings: r.annualSavings, currency: r.currency, term: r.term, lookback: r.lookback });
  }
  // Advisor quotes reservation savings in US dollars whatever the bill's currency. With the exchange rate
  // from the bill itself, they're converted; without it, they're shown but not added up.
  const rate = c.raw.usdRate ?? null;
  const inBill = (r: AdvisorRec) => (r.annualSavings == null ? null : !r.currency || r.currency === c.cur ? r.annualSavings / 12 : r.currency === "USD" && rate ? (r.annualSavings * rate) / 12 : null);
  for (const r of advice.values())
    out.push({
      id: `adv-${r.id}`, source: "Azure Advisor", counted: true, kind: /reserv|savings plan/i.test(r.problem) ? "commit" : /right-?size|shutdown|underutilized/i.test(r.problem) ? "rightsize" : "config",
      confidence: "high", effort: /reserv|savings plan/i.test(r.problem) ? "medium" : "low", scopeId: r.resourceId,
      monthly: inBill(r),
      foreign: r.annualSavings != null && inBill(r) == null && r.currency && r.currency !== c.cur ? { monthly: r.annualSavings / 12, currency: r.currency } : undefined,
      resources: r.resourceId.includes("/providers/") ? [{ id: r.resourceId, name: c.invById.get(r.resourceId)?.name ?? nameOfId(r.resourceId), monthly: monthlyOf(r.resourceId) }] : [],
      title: r.sku ? `${r.problem.replace(/ to save over.*$/i, "")}: ${r.sku}${r.region ? ` in ${r.region}` : ""}`
        : `${(r.problem || r.solution).replace(/^\(preview\)\s*/i, "")}${r.impactedValue && !/^[0-9a-f-]{36}$/i.test(r.impactedValue) ? `: ${r.impactedValue}` : ""}`,
      detail: [r.solution !== r.problem ? r.solution : "", r.impactedValue && !/^[0-9a-f-]{36}$/i.test(r.impactedValue) ? `Affects ${r.impactedValue}.` : "",
        r.term ? `The figure is for a ${r.term === "P3Y" ? "3-year" : "1-year"} term${r.lookback ? `, based on the last ${r.lookback} days of usage` : ""}.` : "",
        r.best3 != null && r.term !== "P3Y" && r.annualSavings != null && r.best3 > r.annualSavings * 1.05 ? `A 3-year term would save about ${money(r.currency === "USD" && rate && c.cur !== "USD" ? (r.best3 * rate) / 12 : r.best3 / 12, r.currency === "USD" && rate ? c.cur : r.currency ?? c.cur)} a month instead.` : "",
        r.currency === "USD" && c.cur !== "USD" && rate && r.annualSavings != null ? `Advisor states ${money(r.annualSavings / 12, "USD")} a month in US dollars; converted at ${money(rate, c.cur, { precise: true })} per dollar, the rate on your own bill over the last 30 days.` : "",
        r.n > 1 ? `Advisor lists this ${r.n} times (once per term and lookback); they're alternatives, so it's counted once.` : "", r.annualSavings != null && r.currency && r.currency !== c.cur && inBill(r) == null ? `Advisor estimates ${money(r.annualSavings / 12, r.currency)} a month, in a different currency from your bill, and your bill has no exchange rate to convert it with.` : ""].filter(Boolean).join(" "),
      action: "Open Azure Advisor › Cost for the details Azure used to work this out.",
    });

  return out;
}


// ─── Savings plans or reservations, not both ──────────────────────────────────
// A savings plan and reservations are two ways to commit to the same usage: once a VM is covered by a
// reservation, a savings plan can't discount it again. Advisor recommends both for the same subscription, so
// for each subscription and kind of usage (compute, databases) only the better option is counted: the
// savings plan, or all the reservations it would cover together. The other stays listed, struck through.
const RESERVATION_FAMILY: [RegExp, "compute" | "database"][] = [
  [/virtual machine reserved|app service reserved|container apps? reserved|dedicated host reserved/i, "compute"],
  [/sql paas db reserved|sql database reserved|managed instance reserved|postgresql reserved|mysql reserved/i, "database"],
];
function familyOfCommit(r: Rec): { family: "compute" | "database"; plan: boolean } | null {
  if (r.source !== "Azure Advisor" || r.kind !== "commit") return null;
  if (/savings plan/i.test(r.title)) return /database_savings_plan|database savings/i.test(r.title) ? { family: "database", plan: true } : /compute_savings_plan|compute savings|savings plan/i.test(r.title) ? { family: "compute", plan: true } : null;
  const hit = RESERVATION_FAMILY.find(([re]) => re.test(r.title));
  return hit ? { family: hit[1], plan: false } : null;
}
function alternativesOnly(recs: Rec[], cur: string) {
  const groups = new Map<string, { plans: Rec[]; reservations: Rec[] }>();
  for (const r of recs) {
    const f = familyOfCommit(r);
    if (!f || r.monthly == null || !r.counted) continue;
    const sub = /\/subscriptions\/([^/]+)/i.exec(r.scopeId ?? "")?.[1]?.toLowerCase() ?? "";
    const k = `${sub}|${f.family}`;
    const g = groups.get(k) ?? { plans: [], reservations: [] };
    (f.plan ? g.plans : g.reservations).push(r);
    groups.set(k, g);
  }
  for (const [k, g] of groups) {
    if (!g.plans.length || !g.reservations.length) continue;
    const family = k.split("|")[1];
    // Several plan recommendations for one subscription are sizes of the same plan: the largest is the option.
    const plan = g.plans.reduce((a, b) => ((b.monthly ?? 0) > (a.monthly ?? 0) ? b : a));
    const resTotal = g.reservations.reduce((a, r) => a + (r.monthly ?? 0), 0);
    const keepPlan = (plan.monthly ?? 0) >= resTotal;
    const loser = keepPlan ? g.reservations : g.plans;
    const why = keepPlan
      ? `An alternative to the ${family} savings plan for this subscription (${money(plan.monthly, cur)} a month), which saves more than these reservations together (${money(resTotal, cur)}). Buy one or the other, so only the savings plan is added to the total.`
      : `An alternative to this subscription's ${family} reservations, which save more together (${money(resTotal, cur)} a month) than the savings plan (${money(plan.monthly, cur)}). Buy one or the other, so only the reservations are added to the total.`;
    for (const r of loser) { r.counted = false; r.uncountedWhy = why; }
    for (const r of g.plans) if (r !== plan && keepPlan) { r.counted = false; r.uncountedWhy = "Another size of the same savings plan above; only the largest is counted."; }
  }
}

// ─── One day, explained ───────────────────────────────────────────────────────
// Every item's cost on a day next to what it usually costs then (the same weekday over the previous four
// weeks when costs follow the week), biggest differences first.
export function dayBreakdown(a: Analysis, date: string) {
  const raw = a.raw;
  const i = raw.days.indexOf(date);
  if (i < 0) return null;
  const weekly = Math.max(...a.weekdayFactors) - Math.min(...a.weekdayFactors) > 0;
  const ref = weekly ? [7, 14, 21, 28].map((k) => i - k).filter((k) => k >= 0) : range(Math.max(0, i - 14), i - 1);
  const names = new Map(a.items.map((x) => [x.key, x.name]));
  const rows = raw.items
    .map((it) => {
      const typical = ref.length ? median(ref.map((k) => it.daily[k] ?? 0)) : 0;
      const actual = it.daily[i] ?? 0;
      return { key: it.key, name: names.get(it.key) ?? it.key, actual, typical, delta: actual - typical };
    })
    .filter((r) => r.actual > 0.005 || r.typical > 0.005)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
  const day = a.days[i];
  return { date, state: day.state, total: day.total, typical: sum(rows.map((r) => r.typical)), anomaly: day.anomaly ?? null, rows, basis: weekly ? "same weekday, previous 4 weeks" : "previous 14 days" };
}
