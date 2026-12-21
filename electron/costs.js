// Costs: what a subscription or resource group costs per day, read from Azure Cost Management, plus the
// inventory (Resource Graph), Azure Advisor's cost recommendations and request volume (Application Insights)
// that src/tools/costs/analyze.ts needs to explain, forecast and suggest savings. Everything here only reads.
//
// Cost Management is heavily rate limited (a few queries per minute per scope, weighted by the number of
// months queried), so its queries run one at a time, honour its retry-after headers, and results are
// cached for 30 minutes. Its data lags by 8–24 hours, which the analysis accounts for.
import { AppError, armList, request, token } from "./core.js";
import { components, run as runKql } from "./insights.js";

const COST_API = "2023-11-01";
// History starts on the 1st of a month: `months` full months plus this month so far.
const MONTHS = [3, 6, 12]; // the UI shows 1 and 2 months from a 3-month read
const METER_DAYS = 56; // the per-meter series only needs 8 weeks
const USAGE_DAYS = 30;
// Two ways to count the same bill. "actual" is what's invoiced each day: a reservation or savings plan is one
// lump on the day it's bought, and the usage it covers costs nothing. "amortized" spreads each purchase over
// the days it covers and charges it to the resources that used it, so every subscription carries its true
// running cost (the way FinOps reports usually count).
const BASES = { actual: "ActualCost", amortized: "AmortizedCost" };
const basisOf = (b) => (b in BASES ? b : "amortized");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const day = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => day(new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5));
const todayUtc = () => day(new Date());

// ─── Resource groups (for the sidebar; no cost queries) ───────────────────────
export async function resourceGroups(subId) {
  const list = await armList(subId, `/subscriptions/${subId}/resourcegroups`, { apiVersion: "2021-04-01", what: "list resource groups" });
  return list.map((g) => ({ id: g.id, name: g.name, location: g.location, subscriptionId: subId })).sort((a, b) => a.name.localeCompare(b.name));
}

// ─── Cost Management query ────────────────────────────────────────────────────
// Its per-scope quota is the one that bites, so each subscription has its own queue: queries against one
// subscription run one at a time, while different subscriptions (the all-subscriptions page) run side by side.
const queues = new Map();
const serial = (subId, fn) => {
  const p = (queues.get(subId) ?? Promise.resolve()).then(fn, fn);
  queues.set(subId, p.catch(() => {}));
  return p;
};
// Identical queries (the all-subscriptions page and a subscription's own page both read daily cost per
// resource group) share one result for 30 minutes, or 3 minutes when the user asks for fresh data.
const rowsCache = new Map();

function costError(status, body) {
  const code = body?.error?.code ?? "";
  const message = body?.error?.message ?? (typeof body === "string" ? body.slice(0, 300) : "");
  const both = `${code} ${message}`;
  if (status === 404 && /SubscriptionNotFound/i.test(both))
    return new AppError("Azure says this subscription no longer exists, but az still has it cached. Run `az account clear` and `az login` to refresh.", "SUBSCRIPTION_NOT_FOUND");
  if (/IndirectCostDisabled|BillingAccessDenied|ViewChargesDisabled|AccountCostDisabled|DepartmentCostDisabled/i.test(both))
    return new AppError("This subscription's billing account hides costs from subscription users. An enterprise or billing admin has to turn on “view charges” (AO view charges / DA view charges) for you to see them.", "COST_HIDDEN", message);
  if (/SubscriptionTypeNotSupported|OfferNotSupported|Unsupported.*(offer|subscription)|not supported for/i.test(both))
    return new AppError("Cost Management doesn't support this subscription's offer type (for example some sponsorship, free-trial or CSP legacy offers), so there's no cost data to read.", "COST_UNSUPPORTED", message);
  if (status === 401) return new AppError("Azure rejected your az CLI token. Run `az login` again.", "UNAUTHENTICATED", message);
  if (status === 403 || /RBACAccessDenied|AuthorizationFailed/i.test(code))
    return new AppError("You can't read costs here. Reader or Cost Management Reader on the subscription or resource group is enough.", "FORBIDDEN", message);
  if (status === 429) return new AppError("Cost Management is rate limiting queries right now. Wait a minute and refresh.", "RATE_LIMITED", message);
  return new AppError(message || `Cost Management returned HTTP ${status}.`, code || `HTTP_${status}`);
}

const retryAfter = (res) => {
  for (const h of ["x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after", "x-ms-ratelimit-microsoft.costmanagement-entity-retry-after", "x-ms-ratelimit-microsoft.costmanagement-tenant-retry-after", "x-ms-ratelimit-microsoft.costmanagement-client-retry-after", "retry-after"]) {
    const v = Number(res.headers.get(h));
    if (Number.isFinite(v) && v > 0) return v;
  }
  return null;
};

// One POST, retried on throttling and server errors (a query reads, so retrying is safe).
// What the cost queue is waiting on, for the window to show instead of a spinner that looks stuck.
// Cost Management allows only a few queries per scope in a short window and answers the rest with 429 and
// a retry-after of 20–60 seconds.
const statusListeners = new Set();
export const onStatus = (fn) => (statusListeners.add(fn), () => statusListeners.delete(fn));
const setStatus = (s) => statusListeners.forEach((fn) => fn(s));

async function post(subId, url, body) {
  for (let attempt = 0; ; attempt++) {
    const res = await request(url, {
      method: "POST",
      retry: false,
      timeout: 120_000,
      headers: { authorization: `Bearer ${await token(subId)}`, "content-type": "application/json", "ClientType": "Azimuth" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    if (res.ok) return json;
    const wait = retryAfter(res);
    if ((res.status === 429 || res.status >= 500) && attempt < 3 && (wait ?? 0) <= 75) {
      const ms = (wait ?? 5 * 2 ** attempt) * 1000 + 250;
      setStatus({ waitingUntil: Date.now() + ms, reason: res.status === 429 ? "rate" : "server" });
      await sleep(ms);
      setStatus({ waitingUntil: null });
      continue;
    }
    throw costError(res.status, json);
  }
}

// Runs one query against a scope and returns rows as objects with normalised names:
// date ("YYYY-MM-DD"), cost, quantity, currency and each grouping dimension under its own name.
// Purchases (reservations, savings plans, Marketplace) are billed as lump sums on one day a month. They're
// kept as their own series, "(purchases)", so the analysis can treat them as recurring rather than as spikes.
export const PURCHASES = "(purchases)";
const USAGE_ONLY = { dimensions: { name: "ChargeType", operator: "In", values: ["Usage"] } };

// The same daily cost in US dollars as well, where the agreement provides it (Enterprise Agreements and
// Microsoft Customer Agreements do). Dividing one by the other gives the exchange rate Microsoft actually
// billed at, which converts Azure Advisor's savings (always quoted in USD) into the billing currency.
async function costQueryWithUsd(subId, scope, opts, fresh) {
  try {
    return await costQuery(subId, scope, { ...opts, usd: true }, fresh);
  } catch (e) {
    if (/HTTP_400|BadRequest|CostUSD|invalid/i.test(`${e.code} ${e.message}`)) return costQuery(subId, scope, opts, fresh);
    throw e;
  }
}
// Billing currency per US dollar over the last 30 days of rows, or null without USD amounts.
function usdRateOf(rows, currency, since) {
  let local = 0, usd = 0;
  for (const r of rows) if (r.usd > 0 && r.currency === currency && r.date >= since) { local += r.cost; usd += r.usd; }
  return usd > 0 && local > 0 ? local / usd : null;
}

async function costQuery(subId, scope, { from, to, granularity, grouping, quantity, filter, usd, basis = "actual" }, fresh = false) {
  const body = {
    type: BASES[basis],
    timeframe: "Custom",
    timePeriod: { from: `${from}T00:00:00Z`, to: `${to}T23:59:59Z` },
    dataset: {
      granularity,
      aggregation: { totalCost: { name: "Cost", function: "Sum" }, ...(quantity ? { totalQuantity: { name: "UsageQuantity", function: "Sum" } } : {}), ...(usd ? { totalUsd: { name: "CostUSD", function: "Sum" } } : {}) },
      grouping: grouping.map((name) => ({ type: "Dimension", name })),
      ...(filter ? { filter } : {}),
    },
  };
  const ck = `${scope}|${JSON.stringify(body)}`;
  const hit = rowsCache.get(ck);
  if (hit && Date.now() - hit.at < (fresh ? 3 : 30) * 60_000) return hit.rows;
  const rows = await serial(subId, async () => {
    let url = `https://management.azure.com${scope}/providers/Microsoft.CostManagement/query?api-version=${COST_API}`;
    let columns = null;
    const rows = [];
    for (let page = 0; url && page < 200; page++) {
      const json = await post(subId, url, body);
      columns ??= json?.properties?.columns ?? [];
      rows.push(...(json?.properties?.rows ?? []));
      url = json?.properties?.nextLink || null;
    }
    const names = (columns ?? []).map((c) => c.name.toLowerCase());
    const find = (...cands) => cands.map((c) => names.indexOf(c.toLowerCase())).find((i) => i >= 0) ?? -1;
    const iCost = find("Cost", "PreTaxCost", "totalCost", "CostInBillingCurrency");
    const iQty = find("UsageQuantity", "totalQuantity");
    const iUsd = find("CostUSD", "totalUsd");
    const iDate = find("UsageDate", "Date");
    const iCur = find("Currency", "BillingCurrency");
    const iGroups = grouping.map((g) => find(g));
    return rows.map((r) => {
      const o = { cost: Number(r[iCost]) || 0, currency: iCur >= 0 ? r[iCur] : null };
      if (iQty >= 0) o.quantity = Number(r[iQty]) || 0;
      if (iUsd >= 0) o.usd = Number(r[iUsd]) || 0;
      if (iDate >= 0) { const s = String(r[iDate]); o.date = /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10); }
      grouping.forEach((g, k) => { o[g] = iGroups[k] >= 0 ? String(r[iGroups[k]] ?? "") : ""; });
      return o;
    });
  });
  rowsCache.set(ck, { at: Date.now(), rows });
  return rows;
}

// ─── Inventory (Resource Graph) ───────────────────────────────────────────────
// One query returns every resource in the scope with just the properties the savings rules look at.
const INVENTORY = `
| extend p = properties
| project id = tolower(id), name, type = tolower(type), kind, location, resourceGroup, tags,
  skuName = tostring(sku.name), skuTier = tostring(sku.tier), skuCapacity = toint(sku.capacity), managedBy = tostring(managedBy),
  diskState = tostring(p.diskState), diskSizeGB = toint(p.diskSizeGB), ipConfig = tostring(p.ipConfiguration.id), natGateway = tostring(p.natGateway.id),
  sites = toint(p.numberOfSites), vmSize = tostring(p.hardwareProfile.vmSize), power = tostring(coalesce(p.extended.instanceView.powerState.code, p.powerState.code)),
  sampling = todouble(p.SamplingPercentage), retention = toint(coalesce(p.retentionInDays, p.RetentionInDays)), dailyCapGb = todouble(p.workspaceCapping.dailyQuotaGb),
  psku = tostring(p.sku.name), accessTier = tostring(p.accessTier), created = tostring(coalesce(p.timeCreated, p.creationTime, p.createdTime)),
  serverless = tostring(p.capabilities) contains 'EnableServerless',
  pools = iff(type =~ 'microsoft.containerservice/managedclusters', p.agentPoolProfiles, dynamic(null)), nodeRg = tostring(p.nodeResourceGroup),
  schedTarget = tolower(tostring(p.targetResourceId)), schedStatus = tostring(p.status), schedTime = tostring(p.dailyRecurrence['time'])
| limit 5000`;

async function inventory(subId, rg) {
  const query = `resources ${rg ? `| where resourceGroup =~ '${rg.replace(/'/g, "''")}'` : ""} ${INVENTORY}`;
  const out = [];
  let skipToken;
  for (let page = 0; page < 5; page++) {
    const res = await request("https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01", {
      method: "POST",
      retry: true, // read-only
      timeout: 60_000,
      headers: { authorization: `Bearer ${await token(subId)}`, "content-type": "application/json" },
      body: JSON.stringify({ subscriptions: [subId], query, options: { resultFormat: "objectArray", $top: 1000, ...(skipToken ? { $skipToken: skipToken } : {}) } }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      // The top-level message is a support reference; the reason is in the details.
      const why = [];
      for (const d of json?.error?.details ?? []) for (const x of [d, ...(d.details ?? [])]) if (x.message && !why.includes(x.message)) why.push(x.message);
      throw new AppError(why.join(" ") || json?.error?.message || `Resource Graph returned HTTP ${res.status}.`, json?.error?.code ?? `HTTP_${res.status}`);
    }
    out.push(...(json?.data ?? []));
    skipToken = json?.$skipToken;
    if (!skipToken) break;
  }
  return out.map((r) => ({
    ...r,
    tags: r.tags && typeof r.tags === "object" ? r.tags : {},
    pools: Array.isArray(r.pools) ? r.pools.map((p) => ({ name: p.name, mode: p.mode, vmSize: p.vmSize, autoscale: !!p.enableAutoScaling, min: p.minCount ?? null, max: p.maxCount ?? null, count: p.count ?? null })) : null,
    nodeRg: r.nodeRg || null,
  }));
}

// ─── Azure Advisor ────────────────────────────────────────────────────────────
async function advisor(subId, rg) {
  const list = await armList(subId, `/subscriptions/${subId}/providers/Microsoft.Advisor/recommendations?$filter=${encodeURIComponent("Category eq 'Cost'")}`, { apiVersion: "2023-01-01", what: "read Azure Advisor recommendations", limit: 500 });
  const want = rg ? `/resourcegroups/${rg.toLowerCase()}/` : null;
  return list
    .map((r) => {
      const p = r.properties ?? {};
      const ep = p.extendedProperties ?? {};
      const annual = Number(ep.annualSavingsAmount ?? ep.savingsAmount);
      return {
        id: r.name ?? r.id,
        problem: p.shortDescription?.problem ?? "",
        solution: p.shortDescription?.solution ?? "",
        resourceId: String(p.resourceMetadata?.resourceId ?? r.id.split("/providers/Microsoft.Advisor/")[0]).toLowerCase(),
        impactedField: p.impactedField ?? "",
        impactedValue: p.impactedValue ?? "",
        impact: p.impact ?? "",
        annualSavings: Number.isFinite(annual) && annual > 0 ? annual : null,
        currency: ep.savingsCurrency ?? null,
        term: ep.term ?? null,
        sku: ep.displaySKU ?? ep.sku ?? ep.vmSize ?? null,
        region: ep.region ?? ep.location ?? null,
        lookback: Number(ep.lookbackPeriod) || null,
      };
    })
    .filter((r) => (want ? r.resourceId.includes(want) : true));
}

// ─── Traffic (Application Insights requests per day) ──────────────────────────
// Lets the analysis relate usage-driven cost to load. Uses the Application Insights resources in the
// resource group, or the first six in the subscription when the group has none.
async function traffic(subId, rg, inv, days) {
  const inRg = inv.filter((r) => r.type === "microsoft.insights/components").map((r) => r.id);
  const all = await components(subId).catch(() => []);
  let picked = all.filter((c) => inRg.includes(c.id.toLowerCase()));
  let source = "rg";
  if (!picked.length) { picked = all.slice(0, 6); source = "subscription"; }
  if (!picked.length) return null;
  const from = days[days.length - METER_DAYS];
  const results = await Promise.all(picked.map((c) =>
    runKql(c, "requests | summarize n = sum(itemCount) by d = bin(timestamp, 1d)", `${from}T00:00:00Z/${addDays(days[days.length - 1], 1)}T00:00:00Z`).catch(() => null),
  ));
  const byDay = new Map();
  const used = [];
  results.forEach((r, i) => {
    if (!r || !r.rows.length) return;
    used.push(picked[i].name);
    for (const [d, n] of r.rows) { const k = String(d).slice(0, 10); byDay.set(k, (byDay.get(k) ?? 0) + Number(n || 0)); }
  });
  if (!used.length) return null;
  return { source, components: used, daily: days.map((d, i) => (i < days.length - METER_DAYS ? null : byDay.get(d) ?? 0)) };
}

// ─── Shared helpers ───────────────────────────────────────────────────────────
// Under actual cost every non-usage charge (purchases, refunds) is a lump sum. Under amortized cost those are
// spread into usage, and what's left that isn't usage is either an unamortizable purchase (Marketplace) or
// unused reservation / savings-plan time, which is a real daily cost of its own resource group.
const isPurchase = (basis) => (r) => !!r.ChargeType && (basis === "amortized" ? /^(purchase|refund)$/i.test(r.ChargeType) : !/^usage$/i.test(r.ChargeType));
// History starts on the 1st of the month `months` back and runs to today (UTC).
function historyDays(months) {
  const today = todayUtc();
  const t = new Date(`${today}T00:00:00Z`);
  const first = day(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - months, 1)));
  const HISTORY = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 864e5) + 1;
  return { today, HISTORY, days: Array.from({ length: HISTORY }, (_, i) => addDays(first, i)) };
}
function mainCurrency(rows, warnings) {
  const currencies = new Map();
  for (const r of rows) if (r.currency) currencies.set(r.currency, (currencies.get(r.currency) ?? 0) + Math.abs(r.cost));
  const currency = [...currencies.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "USD";
  if (currencies.size > 1) warnings.push(`Costs here are billed in more than one currency; only ${currency} amounts are shown.`);
  return currency;
}
// Rows → [key, { row, daily[] }] aligned to `days`, in one currency.
function seriesOf(days, currency) {
  const index = new Map(days.map((d, i) => [d, i]));
  return (rows, keyOf) => {
    const m = new Map();
    for (const r of rows) {
      if (r.currency && r.currency !== currency) continue;
      const i = index.get(r.date);
      if (i === undefined) continue;
      const k = keyOf(r);
      if (!m.has(k)) m.set(k, { row: r, daily: new Array(days.length).fill(0) });
      m.get(k).daily[i] += r.cost;
    }
    return [...m.entries()];
  };
}

// ─── One subscription, briefly (for the all-subscriptions page) ───────────────
// Two cost queries instead of three plus inventory: daily cost per resource group (the same query a
// subscription's own page makes, so whichever runs first serves both) and daily cost per service over the
// last 8 weeks, plus Azure Advisor's cost recommendations.
const summaries = new Map();
export async function summary({ subId, months = 3, basis, force = false }) {
  if (!MONTHS.includes(months)) months = 3;
  basis = basisOf(basis);
  const key = `${subId}|${months}|${basis}`;
  const hit = summaries.get(key);
  if (hit?.value && Date.now() - hit.at < (force ? 3 : 30) * 60_000) return hit.value;
  const pending = hit?.pending && !force ? hit.pending : loadSummary(subId, months, basis, force);
  summaries.set(key, { ...hit, pending });
  try {
    const value = await pending;
    summaries.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    summaries.delete(key);
    throw e;
  }
}

async function loadSummary(subId, months, basis, fresh) {
  const { today, days, HISTORY } = historyDays(months);
  const path = `/subscriptions/${subId}`;
  const warnings = [];
  const adv = advisor(subId, null).catch(() => []);
  const groups = await costQueryWithUsd(subId, path, { from: days[0], to: today, granularity: "Daily", grouping: ["ResourceGroupName", "ChargeType"], basis }, fresh);
  const services = await costQuery(subId, path, { from: days[HISTORY - METER_DAYS], to: today, granularity: "Daily", grouping: ["MeterCategory"], filter: USAGE_ONLY, basis }, fresh)
    .catch((e) => { warnings.push(`Couldn't break costs down by service (${e.message}).`); return []; });
  const currency = mainCurrency(groups, warnings);
  const series = seriesOf(days, currency);
  return {
    subId, months, basis, currency, today, days,
    groups: series(groups, (r) => (isPurchase(basis)(r) ? PURCHASES : (r.ResourceGroupName || "(none)").toLowerCase())).map(([key, v]) => ({ key, daily: v.daily })),
    services: series(services, (r) => r.MeterCategory || "Other").map(([name, v]) => ({ name, daily: v.daily })),
    serviceFrom: HISTORY - METER_DAYS,
    advisor: await adv,
    usdRate: usdRateOf(groups, currency, days[Math.max(0, HISTORY - 31)]),
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}

// ─── Scope ────────────────────────────────────────────────────────────────────
const cache = new Map();

export async function scope({ subId, rg = null, months = 3, basis, force = false }) {
  if (!MONTHS.includes(months)) months = 3;
  basis = basisOf(basis);
  const key = `${subId}|${(rg ?? "").toLowerCase()}|${months}|${basis}`;
  const hit = cache.get(key);
  // A refresh within 3 minutes of the last read returns the same data: Cost Management only updates a few
  // times a day, and querying again so soon just runs into its rate limit.
  if (hit?.value && Date.now() - hit.at < (force ? 3 : 30) * 60_000) return hit.value;
  const pending = hit?.pending && !force ? hit.pending : load(subId, rg, months, basis, force);
  cache.set(key, { ...hit, pending });
  try {
    const value = await pending;
    cache.set(key, { at: Date.now(), value });
    return value;
  } catch (e) {
    cache.delete(key);
    throw e;
  }
}

async function load(subId, rg, months, basis, fresh = false) {
  const { today, days, HISTORY } = historyDays(months);
  const path = rg ? `/subscriptions/${subId}/resourceGroups/${encodeURIComponent(rg)}` : `/subscriptions/${subId}`;
  const dim = rg ? "ResourceId" : "ResourceGroupName";
  const warnings = [];

  // Inventory, Advisor and traffic use other APIs, so they run alongside the (serialised) cost queries.
  const inv = inventory(subId, rg).catch((e) => { warnings.push(`Couldn't read the resource inventory (${e.message}), so savings that depend on resource settings are missing.`); return []; });
  const adv = advisor(subId, rg).catch(() => []);

  // The main series must work; the others degrade to warnings.
  const items = await costQueryWithUsd(subId, path, { from: days[0], to: today, granularity: "Daily", grouping: [dim, "ChargeType"], basis }, fresh);
  const meters = await costQuery(subId, path, { from: days[HISTORY - METER_DAYS], to: today, granularity: "Daily", grouping: ["MeterCategory", "Meter"], filter: USAGE_ONLY, basis }, fresh)
    .catch((e) => { warnings.push(`Couldn't break costs down by meter (${e.message}).`); return []; });
  const usage = await costQuery(subId, path, { from: days[HISTORY - USAGE_DAYS], to: today, granularity: "None", grouping: ["ResourceId", "Meter"], quantity: true, filter: USAGE_ONLY, basis }, fresh)
    .catch((e) => { warnings.push(`Couldn't read per-resource usage (${e.message}).`); return []; });

  const currency = mainCurrency(items, warnings);
  const series = seriesOf(days, currency);

  const invList = await inv;
  const value = {
    subId, rg, months, basis, currency, today, days,
    items: series(items, (r) => (isPurchase(basis)(r) ? PURCHASES : (r[dim] || "(none)").toLowerCase())).map(([key, v]) => ({ key, daily: v.daily })),
    meters: series(meters, (r) => `${r.MeterCategory}|${r.Meter}`).map(([, v]) => ({ category: v.row.MeterCategory || "Other", meter: v.row.Meter || "Other", daily: v.daily })),
    meterFrom: HISTORY - METER_DAYS,
    usage: usage.filter((r) => !r.currency || r.currency === currency).map((r) => ({ resourceId: (r.ResourceId || "").toLowerCase(), meter: r.Meter || "Other", cost: r.cost, quantity: r.quantity ?? 0 })),
    inventory: invList,
    advisor: await adv,
    usdRate: usdRateOf(items, currency, days[Math.max(0, HISTORY - 31)]),
    traffic: await traffic(subId, rg, invList, days).catch(() => null),
    warnings,
    fetchedAt: new Date().toISOString(),
  };
  return value;
}
