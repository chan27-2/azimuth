// Daily cost for the chosen months, stacked by the five biggest items, then the forecast with its likely
// range. Days still arriving are drawn faint with the expected value marked. Click a day to explain it.
import { useLayoutEffect, useRef, useState } from "react";
import type { Analysis } from "./analyze";
import { money } from "./analyze";
import { cn } from "../../lib/util";
import { OTHER, SERIES } from "../../ui/palette";

// Muted hues (src/ui/palette.ts), slightly translucent so the chart reads clearly without shouting.
export { SERIES, OTHER };
export const colorOf = (k: number, n: number) => (k === n - 1 ? OTHER : SERIES[k]);

const H = 230, PAD = { l: 58, r: 10, t: 18, b: 24 };

function niceStep(max: number) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? raw;
}
const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });

export function CostChart({ a, from, selected, onSelect }: { a: Analysis; from?: string; selected?: string; onSelect: (date: string | null) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  const [hover, setHover] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(320, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Only days from `from` are drawn; the analysis behind them always uses the full history.
  const start = from ? Math.max(0, a.days.findIndex((d) => d.date >= from)) : 0;
  const shown = a.days.slice(start);
  const N = shown.length;
  const future = a.forecast.filter((p) => p.date > a.today).slice(0, from ? Math.max(30, Math.round(N / 2)) : 60);
  const byDate = new Map(a.forecast.map((p) => [p.date, p]));
  const cols = N + future.length;
  const plotW = w - PAD.l - PAD.r, plotH = H - PAD.t - PAD.b;
  const colW = plotW / cols;
  const gap = colW > 5 ? 2 : colW > 2.5 ? 1 : 0;
  // Stacked segments need a visible seam in a grey palette.
  const bw = Math.max(0.8, colW - gap);
  const max = Math.max(1e-9, ...shown.map((d) => d.total), ...future.map((p) => p.hi)) * 1.06;
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const y = (v: number) => PAD.t + plotH - (v / top) * plotH;
  const x = (i: number) => PAD.l + i * colW;
  const nStack = a.stackKeys.length;

  const band = future.length
    ? `M${future.map((p, k) => `${x(N + k) + colW / 2},${y(p.hi)}`).join("L")}L${[...future].reverse().map((p, k) => `${x(N + future.length - 1 - k) + colW / 2},${y(p.lo)}`).join("L")}Z`
    : "";
  const line = future.length ? `M${x(N - 1) + colW / 2},${y(a.kpi.runRate)}L${future.map((p, k) => `${x(N + k) + colW / 2},${y(p.mid)}`).join("L")}` : "";
  const months = [...shown.map((d) => d.date), ...future.map((p) => p.date)].map((d, i) => ({ d, i })).filter(({ d }) => d.endsWith("-01"));
  const shift = a.shifts[0] && a.shifts[0].index >= start ? { ...a.shifts[0], index: a.shifts[0].index - start } : null;

  const h = hover;
  const tip = h == null ? null : h < N ? { kind: "day" as const, d: shown[h], f: byDate.get(shown[h].date) } : { kind: "future" as const, p: future[h - N] };
  const tipX = h == null ? 0 : Math.min(Math.max(x(h) + colW / 2, 130), w - 130);

  return (
    <div ref={root} className="relative select-none" onMouseLeave={() => setHover(null)}>
      <svg width={w} height={H} role="img" aria-label="Daily cost and forecast" className="block">
        <defs>
          <pattern id="arriving" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <rect width="4" height="4" fill="transparent" />
            <line x1="0" y1="0" x2="0" y2="4" stroke="#0a0a0a" strokeWidth="1.6" />
          </pattern>
        </defs>
        {/* grid */}
        {Array.from({ length: Math.round(top / step) + 1 }, (_, k) => k * step).map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={w - PAD.r} y1={y(v)} y2={y(v)} stroke="#262626" strokeWidth={1} strokeDasharray={v === 0 ? undefined : "2 4"} />
            <text x={PAD.l - 8} y={y(v) + 3.5} textAnchor="end" className="fill-fg-3 text-[10.5px] tabular">{money(v, a.currency, { whole: true })}</text>
          </g>
        ))}
        {months.map(({ d, i }) => (
          <g key={d}>
            <line x1={x(i)} x2={x(i)} y1={PAD.t} y2={PAD.t + plotH} stroke="#1f1f1f" />
            <text x={x(i) + 3} y={H - 8} className="fill-fg-3 text-[10.5px]">{new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" })}</text>
          </g>
        ))}
        {/* selection and hover columns */}
        {selected && shown.findIndex((d) => d.date === selected) >= 0 && (
          <rect x={x(shown.findIndex((d) => d.date === selected))} y={PAD.t} width={colW} height={plotH} fill="#ededed" opacity={0.08} rx={2} />
        )}
        {h != null && <rect x={x(h)} y={PAD.t} width={colW} height={plotH} fill="#ededed" opacity={0.05} rx={2} />}
        {/* forecast */}
        <path d={band} fill="#ededed" opacity={0.07} />
        <path d={line} fill="none" stroke="#a1a1a1" strokeWidth={1.5} strokeDasharray="4 3" />
        {/* history bars */}
        {shown.map((d, i) => {
          let acc = 0;
          const faint = d.state !== "complete";
          return (
            <g key={d.date} opacity={faint ? 0.45 : 1}>
              {d.stack.map((v, k) => {
                if (v <= 0) return null;
                const y0 = y(acc), y1 = y(acc + v);
                acc += v;
                const hgt = Math.max(0, y0 - y1 - (k > 0 && gap ? 1 : 0));
                return <rect key={k} x={x(i) + gap / 2} y={y1} width={bw} height={hgt} fill={colorOf(k, nStack)} opacity={h != null && h !== i ? 0.6 : 0.85} rx={bw > 4 ? 1 : 0} />;
              })}
              {faint && acc > 0 && <rect x={x(i) + gap / 2} y={y(acc)} width={bw} height={y(0) - y(acc)} fill="url(#arriving)" />}
            </g>
          );
        })}
        {/* expected value on days still arriving */}
        {shown.map((d, i) => {
          const f = d.state !== "complete" ? byDate.get(d.date) : undefined;
          return f ? <line key={d.date} x1={x(i)} x2={x(i) + colW} y1={y(f.mid)} y2={y(f.mid)} stroke="#a1a1a1" strokeWidth={1.5} strokeDasharray="2 2" /> : null;
        })}
        {/* today */}
        <line x1={x(N)} x2={x(N)} y1={PAD.t - 6} y2={PAD.t + plotH} stroke="#525252" strokeDasharray="3 3" />
        <text x={x(N) + 4} y={PAD.t - 6} className="fill-fg-3 text-[10.5px]">Forecast</text>
        {shift && (
          <g>
            <line x1={x(shift.index)} x2={x(shift.index)} y1={PAD.t} y2={PAD.t + plotH} stroke="#f5a524" strokeDasharray="3 3" opacity={0.8} />
            <text x={x(shift.index) + 4} y={PAD.t + 10} className="fill-warn text-[10.5px]">Step</text>
          </g>
        )}
        {/* anomaly markers */}
        {shown.map((d, i) =>
          d.anomaly ? (
            <circle key={d.date} cx={x(i) + colW / 2} cy={Math.max(PAD.t + 4, y(d.total) - 7)} r={3.5} fill={d.anomaly.kind === "spike" ? "#ff5b4f" : "#a1a1a1"} stroke="#0a0a0a" strokeWidth={2} />
          ) : null,
        )}
        {/* hit targets: full-height columns */}
        {Array.from({ length: cols }, (_, i) => (
          <rect key={i} x={x(i)} y={PAD.t} width={colW} height={plotH} fill="transparent" className={i < N ? "cursor-pointer" : undefined}
            onMouseEnter={() => setHover(i)} onClick={() => i < N && onSelect(shown[i].date === selected ? null : shown[i].date)} />
        ))}
      </svg>
      {tip && (
        <div className="pointer-events-none absolute top-2 z-10 w-[240px] -translate-x-1/2 rounded-lg border border-line-2 bg-bg-2 px-3 py-2 text-[12px] shadow-[0_8px_24px_rgba(0,0,0,0.5)]" style={{ left: tipX }}>
          {tip.kind === "day" ? (
            <>
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium text-fg">{longDate(tip.d.date)}</span>
                <span className="tabular text-fg">{money(tip.d.total, a.currency)}</span>
              </div>
              {tip.d.state !== "complete" && (
                <div className="mt-0.5 text-fg-3">{tip.d.state === "partial" ? "Today, still accumulating" : "Still arriving from Azure"}{tip.f ? ` · expect about ${money(tip.f.mid, a.currency)}` : ""}</div>
              )}
              {tip.d.anomaly && (
                <div className={cn("mt-0.5", tip.d.anomaly.kind === "spike" ? "text-bad" : "text-fg-2")}>
                  {tip.d.anomaly.kind === "spike" ? "Spike" : "Unusually low"}: usually about {money(tip.d.anomaly.expected, a.currency)}
                </div>
              )}
              <div className="mt-1.5 space-y-0.5">
                {tip.d.stack.map((v, k) => (v > 0.005 ? (
                  <div key={k} className="flex items-center gap-2 text-fg-2">
                    <span className="size-2 shrink-0 rounded-[2px]" style={{ background: colorOf(k, nStack) }} />
                    <span className="min-w-0 flex-1 truncate">{a.stackKeys[k].name}</span>
                    <span className="tabular">{money(v, a.currency)}</span>
                  </div>
                ) : null))}
              </div>
              <div className="mt-1.5 text-[11px] text-fg-3">Click to see what changed</div>
            </>
          ) : (
            <>
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium text-fg">{longDate(tip.p.date)}</span>
                <span className="tabular text-fg">≈ {money(tip.p.mid, a.currency)}</span>
              </div>
              <div className="mt-0.5 text-fg-3">Forecast. Likely {money(tip.p.lo, a.currency)} to {money(tip.p.hi, a.currency)}.</div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function Legend({ a }: { a: Analysis }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-fg-2">
      {a.stackKeys.map((s, k) => s.key === "__other" && !a.days.some((d) => d.stack[k] > 0.005) ? null : (
        <span key={s.key} className="flex min-w-0 items-center gap-1.5">
          <span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: colorOf(k, a.stackKeys.length) }} />
          <span className="max-w-[220px] truncate" title={s.name}>{s.name}</span>
        </span>
      ))}
      <span className="flex items-center gap-1.5 text-fg-3">
        <svg width="18" height="8" aria-hidden><line x1="0" x2="18" y1="4" y2="4" stroke="#a1a1a1" strokeWidth="1.5" strokeDasharray="4 3" /></svg>
        Forecast and likely range
      </span>
      <span className="flex items-center gap-1.5 text-fg-3"><span className="size-2.5 rounded-full bg-bad" />Anomaly</span>
    </div>
  );
}

export function Sparkline({ values, className, color = "#a1a1a1" }: { values: number[]; className?: string; color?: string }) {
  const W = 96, Hh = 22;
  const max = Math.max(1e-9, ...values);
  const pts = values.map((v, i) => `${(i / Math.max(1, values.length - 1)) * W},${Hh - 2 - (v / max) * (Hh - 4)}`).join(" ");
  return (
    <svg width={W} height={Hh} className={className} aria-hidden>
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

