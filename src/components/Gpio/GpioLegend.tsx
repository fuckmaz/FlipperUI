/**
 * Colour key for the pin header. Mirrors the pad fills in `PinHeader` —
 * debug, I²C and 1-Wire share the muted "firmware-owned" colour because the
 * token set has no semantic blue.
 */
const LEGEND = [
  { label: "GPIO", dot: "bg-accent" },
  { label: "Power", dot: "bg-success" },
  { label: "Ground", dot: "bg-dim" },
  { label: "Debug", dot: "bg-secondary" },
  { label: "I²C", dot: "bg-secondary" },
  { label: "1-Wire", dot: "bg-secondary" },
] as const;

export function GpioLegend() {
  return (
    <div className="min-w-[260px] flex-1">
      <div className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
        Legend
      </div>
      <div className="flex flex-wrap gap-3.5">
        {LEGEND.map((item) => (
          <div
            key={item.label}
            className="flex items-center gap-1.5 text-[11px] text-secondary"
          >
            <span
              aria-hidden
              className={`h-[9px] w-[9px] rounded-full ${item.dot}`}
            />
            {item.label}
          </div>
        ))}
      </div>
    </div>
  );
}
