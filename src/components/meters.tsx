import type { ReactNode } from "react";

/**
 * The share a meter draws. A limit or account draws what is left, so a shorter
 * bar is worse; memory draws what is used, so a longer bar is worse.
 */
export function ReserveBar({ percent, color, className = "w-10" }: { percent: number | null; color: string; className?: string }) {
  const share = percent === null ? null : Math.max(0, Math.min(100, percent));
  return (
    <span aria-hidden data-meter-bar={share === null ? "" : Math.round(share)} className={`block h-[4px] shrink-0 overflow-hidden rounded-full bg-sunken ${className}`}>
      {share === null ? null : <span className="block h-full rounded-full" style={{ width: `${share}%`, backgroundColor: color }} />}
    </span>
  );
}

/** One reading in a line: a name in the first column, the value and its bar at the right edge. */
export function MeterLine({ label, value, percent, color, bar = true }: { label: ReactNode; value: ReactNode; percent: number | null; color: string; bar?: boolean }) {
  return (
    <span data-meter-line="" className="flex h-[22px] items-center gap-2">
      <span data-meter-label="" className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-primary">{label}</span>
      <span data-meter-value="" className="shrink-0 text-[11px] tabular-nums text-muted">{value}</span>
      {bar ? <ReserveBar percent={percent} color={color} /> : null}
    </span>
  );
}
