// Demo costs: a fictional Acme estate billed per meter, generated from seeds so it's stable between
// refreshes. Built to exercise the analysis: growth driven by traffic, a scale-out step, a one-day egress
// spike, a resource that appeared recently, orphaned disks and IPs, and Premium tiers in development.
import { SUB_DEV, SUB_PROD, SUB_SIDE, rng, wait } from "./core.js";

const METER_DAYS = 56;
const USAGE_DAYS = 30;
const day = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => day(new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5));
const dow = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();

// Requests per day: weekday-heavy, growing. Development is used on weekdays only.
const WEEK = { prod: [0.52, 1.06, 1.02, 1.0, 1.0, 0.96, 0.56], dev: [0.18, 1.1, 1.05, 1.05, 1.0, 0.9, 0.2], side: [1.2, 1, 1, 1, 1, 1, 1.25] };
function trafficOf(env, t, iso) {
  const r = rng(`traffic|${env}|${iso}`);
  const base = env === "prod" ? 1.05e6 * 1.0055 ** t : env === "dev" ? 22_000 * 1.002 ** t : 1_800;
  return Math.round(base * WEEK[env][dow(iso)] * (0.95 + r() * 0.1));
}

const fixed = (category, meter, perDay, price, opts = {}) => ({ category, meter, price, qty: (c) => (opts.from != null && c.t < opts.from ? 0 : perDay * (opts.step && c.t >= opts.step[0] ? opts.step[1] : 1)) });
const usage = (category, meter, perRequest, price, opts = {}) => ({
  category, meter, price, noise: 0.08,
  qty: (c) => c.traffic * perRequest * (opts.growth ? opts.growth ** c.t : 1) * (opts.spike && c.t === opts.spike[0] ? opts.spike[1] : 1),
});
const stored = (category, meter, gb0, gbPerDay, price) => ({ category, meter, price, qty: (c) => Math.max(gb0 * 0.2, gb0 + gbPerDay * c.t) / 30 });

const rid = (sub, rg, type, name) => `/subscriptions/${sub}/resourcegroups/${rg}/providers/${type}/${name}`.toLowerCase();
// A child resource (a SQL database) has its parent in the name: "server/databases/db".
const typeOfName = (type, name) => [type, ...name.split("/").filter((_, i) => i % 2 === 1)].join("/").toLowerCase();
const res = (sub, rg, type, name, props, meters) => ({ id: rid(sub, rg, type, name), sub, rg, inv: { name: name.replace("/databases/", "/"), type: typeOfName(type, name), resourceGroup: rg, location: "westeurope", tags: {}, ...props }, meters });

const P = SUB_PROD, D = SUB_DEV, S = SUB_SIDE;
const RESOURCES = [
  // ── acme-prod-rg: the orders platform
  res(P, "acme-prod-rg", "Microsoft.Web/serverfarms", "acme-prod-plan", { skuName: "P1v3", skuTier: "PremiumV3", skuCapacity: 3, sites: 3, kind: "app" },
    [fixed("Azure App Service", "P1 v3 App", 48, 0.2233, { step: [64, 1.5] })]),
  res(P, "acme-prod-rg", "Microsoft.Web/sites", "acme-prod-orders-func", { kind: "functionapp" },
    [usage("Functions", "Total Executions", 0.42e-6, 0.2), usage("Functions", "Execution Time", 0.42 * 0.25, 0.000016)]),
  res(P, "acme-prod-rg", "Microsoft.Sql/servers", "acme-prod-sql/databases/orders", { skuName: "GP_Gen5", skuTier: "GeneralPurpose", skuCapacity: 4, kind: "v12.0,user,vcore" },
    [fixed("SQL Database", "vCore", 96, 0.5045)]),
  res(P, "acme-prod-rg", "Microsoft.ServiceBus/namespaces", "acme-prod-bus", { skuName: "Standard", skuTier: "Standard" },
    [fixed("Service Bus", "Standard Base Unit", 24, 0.0135), usage("Service Bus", "Standard Messaging Operations", 6e-6, 0.8)]),
  res(P, "acme-prod-rg", "Microsoft.Storage/storageAccounts", "acmeprodstorage", { skuName: "Standard_RAGRS", skuTier: "Standard", kind: "StorageV2", accessTier: "Hot" },
    [stored("Storage", "Hot RA-GRS Data Stored", 1800, 6, 0.046), usage("Storage", "Hot RA-GRS Write Operations", 2e-5, 0.11), usage("Storage", "Hot Read Operations", 3e-4, 0.0044),
      usage("Bandwidth", "Standard Data Transfer Out", 4e-5, 0.087, { spike: [81, 9] })]),
  res(P, "acme-prod-rg", "Microsoft.KeyVault/vaults", "acme-prod-kv", { skuName: "standard" },
    [usage("Key Vault", "Operations", 0.5e-4, 0.03)]),
  // ── acme-prod-monitoring-rg
  res(P, "acme-prod-monitoring-rg", "Microsoft.OperationalInsights/workspaces", "acme-prod-logs", { psku: "PerGB2018", retention: 180, dailyCapGb: -1 },
    [usage("Log Analytics", "Analytics Logs Data Ingestion", 1.6e-5, 2.99, { growth: 1.006 }), stored("Log Analytics", "Data Retention", 4000, 40, 0.13)]),
  res(P, "acme-prod-monitoring-rg", "microsoft.insights/components", "acme-prod-appinsights", { kind: "web", sampling: null, retention: 90 }, []),
  // ── acme-prod-web-rg
  res(P, "acme-prod-web-rg", "Microsoft.Compute/virtualMachines", "acme-prod-web-vm", { vmSize: "Standard_D4s_v5", power: "PowerState/running" },
    [fixed("Virtual Machines", "D4s v5", 24, 0.23)]),
  res(P, "acme-prod-web-rg", "Microsoft.Compute/disks", "acme-prod-web-vm_OsDisk_1", { skuName: "Premium_LRS", diskState: "Attached", diskSizeGB: 128, managedBy: "acme-prod-web-vm" },
    [fixed("Storage", "P10 LRS Disk", 1 / 30, 19.71)]),
  res(P, "acme-prod-web-rg", "Microsoft.Compute/disks", "acme-prod-web-data-old", { skuName: "Premium_LRS", diskState: "Unattached", diskSizeGB: 512, managedBy: "" },
    [fixed("Storage", "P20 LRS Disk", 1 / 30, 38.02)]),
  res(P, "acme-prod-web-rg", "Microsoft.Network/publicIPAddresses", "acme-prod-web-ip", { skuName: "Standard", ipConfig: "/subscriptions/x/nic/ipconfig1" },
    [fixed("Virtual Network", "Standard IPv4 Static Public IP", 24, 0.005)]),
  res(P, "acme-prod-web-rg", "Microsoft.Compute/snapshots", "acme-prod-web-snap-2024", { skuName: "Standard_LRS", diskSizeGB: 128, created: "2024-12-02T10:00:00Z" },
    [fixed("Storage", "Snapshots LRS Snapshots", 128 / 30, 0.05)]),

  // ── acme-dev-rg: one group with every non-production habit
  res(D, "acme-dev-rg", "Microsoft.Web/serverfarms", "acme-dev-plan", { skuName: "P1v3", skuTier: "PremiumV3", skuCapacity: 1, sites: 2, kind: "app" },
    [fixed("Azure App Service", "P1 v3 App", 24, 0.2233)]),
  res(D, "acme-dev-rg", "Microsoft.Web/serverfarms", "acme-dev-old-plan", { skuName: "S1", skuTier: "Standard", skuCapacity: 1, sites: 0, kind: "app" },
    [fixed("Azure App Service", "S1 App", 24, 0.095)]),
  res(D, "acme-dev-rg", "Microsoft.Web/sites", "acme-dev-orders-func", { kind: "functionapp" },
    [usage("Functions", "Execution Time", 0.42 * 0.25, 0.000016)]),
  res(D, "acme-dev-rg", "Microsoft.Sql/servers", "acme-dev-sql/databases/orders", { skuName: "GP_Gen5", skuTier: "GeneralPurpose", skuCapacity: 2, kind: "v12.0,user,vcore" },
    [fixed("SQL Database", "vCore", 48, 0.5045)]),
  res(D, "acme-dev-rg", "Microsoft.ServiceBus/namespaces", "acme-dev-bus", { skuName: "Premium", skuTier: "Premium", skuCapacity: 1 },
    [fixed("Service Bus", "Premium Messaging Unit", 24, 0.928)]),
  res(D, "acme-dev-rg", "Microsoft.Compute/virtualMachines", "acme-dev-build-vm", { vmSize: "Standard_D8s_v5", power: "PowerState/running" },
    [fixed("Virtual Machines", "D8s v5", 24, 0.46)]),
  res(D, "acme-dev-rg", "Microsoft.Compute/disks", "acme-dev-build-vm_OsDisk_1", { skuName: "Premium_LRS", diskState: "Attached", diskSizeGB: 256, managedBy: "acme-dev-build-vm" },
    [fixed("Storage", "P15 LRS Disk", 1 / 30, 38.0)]),
  res(D, "acme-dev-rg", "Microsoft.Compute/virtualMachines", "acme-dev-test-vm", { vmSize: "Standard_D4s_v5", power: "PowerState/stopped" },
    [fixed("Virtual Machines", "D4s v5", 24, 0.23)]),
  res(D, "acme-dev-rg", "Microsoft.Network/publicIPAddresses", "acme-dev-old-ip", { skuName: "Standard", ipConfig: "", natGateway: "" },
    [fixed("Virtual Network", "Standard IPv4 Static Public IP", 24, 0.005)]),
  res(D, "acme-dev-rg", "Microsoft.Storage/storageAccounts", "acmedevstorage", { skuName: "Standard_GRS", skuTier: "Standard", kind: "StorageV2", accessTier: "Hot" },
    [stored("Storage", "Hot GRS Data Stored", 300, 1, 0.046), usage("Storage", "Hot GRS Write Operations", 2e-4, 0.11)]),
  res(D, "acme-dev-rg", "Microsoft.OperationalInsights/workspaces", "acme-dev-logs", { psku: "PerGB2018", retention: 30, dailyCapGb: -1 },
    [usage("Log Analytics", "Analytics Logs Data Ingestion", 6.5e-5, 2.99)]),
  res(D, "acme-dev-rg", "microsoft.insights/components", "acme-dev-appinsights", { kind: "web", sampling: null, retention: 90 }, []),
  res(D, "acme-dev-rg", "Microsoft.Search/searchServices", "acme-dev-search", { skuName: "basic" },
    [fixed("Azure Cognitive Search", "Basic Unit", 24, 0.101, { from: 77 })]),

  // ── hobby-rg: nearly free
  res(S, "hobby-rg", "Microsoft.Web/sites", "hobby-dev-events-func", { kind: "functionapp" }, [usage("Functions", "Execution Time", 0.3, 0.000016)]),
  res(S, "hobby-rg", "Microsoft.Storage/storageAccounts", "hobbystorage", { skuName: "Standard_LRS", accessTier: "Hot", kind: "StorageV2" }, [stored("Storage", "Hot LRS Data Stored", 5, 0.05, 0.0208)]),
];
const envOfSub = (sub) => (sub === P ? "prod" : sub === D ? "dev" : "side");

export async function resourceGroups(subId) {
  await wait(120);
  const names = [...new Set(RESOURCES.filter((r) => r.sub === subId).map((r) => r.rg))];
  return names.map((name) => ({ id: `/subscriptions/${subId}/resourceGroups/${name}`, name, location: "westeurope", subscriptionId: subId })).sort((a, b) => a.name.localeCompare(b.name));
}

// Cost lands late: today has about half of what it will, yesterday most of it.
function lag(i, HISTORY) {
  if (i === HISTORY - 1) return (new Date().getUTCHours() / 24) * 0.5;
  if (i === HISTORY - 2) return 0.62;
  return 1;
}

export async function scope({ subId, rg = null, months = 3 }) {
  await wait(700);
  const today = day(new Date());
  const t = new Date(`${today}T00:00:00Z`);
  const first = day(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - ([3, 6, 12].includes(months) ? months : 3), 1)));
  const HISTORY = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / 864e5) + 1;
  const days = Array.from({ length: HISTORY }, (_, i) => addDays(first, i));
  const env = envOfSub(subId);
  const inScope = RESOURCES.filter((r) => r.sub === subId && (!rg || r.rg.toLowerCase() === rg.toLowerCase()));
  // t counts days with 90 = today whatever the window, so step changes and spikes stay on the same dates.
  const tOf = (i) => i - (HISTORY - 91);
  const traffic = days.map((iso, i) => trafficOf(env, tOf(i), iso));

  const items = new Map();
  const meters = new Map();
  const usage = new Map();
  for (const r of inScope) {
    const key = rg ? r.id : r.rg.toLowerCase();
    if (!items.has(key)) items.set(key, new Array(HISTORY).fill(0));
    for (const m of r.meters) {
      const mk = `${m.category}|${m.meter}`;
      if (!meters.has(mk)) meters.set(mk, { category: m.category, meter: m.meter, daily: new Array(HISTORY).fill(0) });
      days.forEach((iso, t) => {
        const noise = m.noise ? 1 - m.noise / 2 + rng(`${r.id}|${mk}|${iso}`)() * m.noise : 1;
        const qty = m.qty({ t: tOf(t), traffic: traffic[t] }) * noise * lag(t, HISTORY);
        const cost = qty * m.price;
        items.get(key)[t] += cost;
        if (t >= HISTORY - METER_DAYS) meters.get(mk).daily[t] += cost;
        if (t >= HISTORY - USAGE_DAYS) {
          const uk = `${r.id}|${m.meter}`;
          const u = usage.get(uk) ?? { resourceId: r.id, meter: m.meter, cost: 0, quantity: 0 };
          u.cost += cost; u.quantity += qty;
          usage.set(uk, u);
        }
      });
    }
  }

  const inventory = inScope.map((r) => ({ id: r.id, kind: "", skuName: "", skuTier: "", skuCapacity: null, managedBy: "", diskState: "", diskSizeGB: null, ipConfig: "", natGateway: "", sites: null, vmSize: "", power: "", sampling: null, retention: null, dailyCapGb: null, psku: "", accessTier: "", created: "", serverless: false, pools: null, nodeRg: null, schedTarget: "", schedStatus: "", schedTime: "", ...r.inv }));
  const vm = RESOURCES.find((r) => r.inv.name === "acme-prod-web-vm");
  const advisor = subId !== P ? [] : [
    { id: "adv-1", problem: "Right-size or shutdown underutilized virtual machines", solution: "Right-size or shutdown underutilized virtual machines", resourceId: vm.id, impactedField: "Microsoft.Compute/virtualMachines", impactedValue: "acme-prod-web-vm", impact: "High", annualSavings: 1008, currency: "USD", term: null },
    { id: "adv-2", problem: "Consider virtual machine reserved instance to save over your on-demand costs", solution: "Buy a reserved instance", resourceId: `/subscriptions/${P}`.toLowerCase(), impactedField: "Microsoft.Subscriptions/subscriptions", impactedValue: "Standard_D4s_v5", impact: "Medium", annualSavings: 712, currency: "USD", term: "P1Y" },
  ].filter((a) => !rg || a.resourceId.includes(`/resourcegroups/${rg.toLowerCase()}/`));

  const comps = inventory.filter((r) => r.type === "microsoft.insights/components").map((r) => r.name);
  return {
    subId, rg, months, currency: "USD", today, days,
    items: [...items.entries()].map(([key, daily]) => ({ key, daily })),
    meters: [...meters.values()],
    meterFrom: HISTORY - METER_DAYS,
    usage: [...usage.values()],
    inventory,
    advisor,
    traffic: env === "side" ? null : {
      source: comps.length ? "rg" : "subscription",
      components: comps.length ? comps : env === "prod" ? ["acme-prod-appinsights", "acme-prod-web-appinsights"] : ["acme-dev-appinsights"],
      daily: traffic.map((n, i) => (i < HISTORY - METER_DAYS ? null : Math.round(n * (i === HISTORY - 1 ? new Date().getUTCHours() / 24 : 1)))),
    },
    warnings: [],
    fetchedAt: new Date().toISOString(),
  };
}

// The all-subscriptions page's light read, derived from the full one.
export async function summary({ subId, months = 3 }) {
  const s = await scope({ subId, months });
  const services = new Map();
  for (const m of s.meters) {
    const d = services.get(m.category) ?? new Array(s.days.length).fill(0);
    m.daily.forEach((v, i) => (d[i] += v));
    services.set(m.category, d);
  }
  return {
    subId, months: s.months, currency: s.currency, today: s.today, days: s.days,
    groups: s.items, services: [...services.entries()].map(([name, daily]) => ({ name, daily })), serviceFrom: s.meterFrom,
    advisor: s.advisor, warnings: [], fetchedAt: s.fetchedAt,
  };
}
