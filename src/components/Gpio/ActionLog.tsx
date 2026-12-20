import { logStatusTone, type GpioLogEntry } from "./gpioLog";

/**
 * Recent-activity log — newest first, scrollable, colour-coded by the state
 * each action left the pin in.
 */
export function ActionLog({ entries }: { entries: ReadonlyArray<GpioLogEntry> }) {
  return (
    <div className="min-w-[260px] flex-1">
      <div className="mb-2.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
        Recent
      </div>
      {entries.length === 0 ? (
        <p className="text-[11px] text-dim">No actions yet.</p>
      ) : (
        <div className="flex max-h-[118px] flex-col gap-[7px] overflow-y-auto pr-1.5">
          {entries.map((entry) => (
            <div key={entry.id} className="flex items-center gap-2.5 text-[11px]">
              <span className="w-[58px] shrink-0 terminal-font text-dim">
                {entry.time}
              </span>
              <span className={`terminal-font ${toneClass(entry.text)}`}>
                {entry.text}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function toneClass(text: string): string {
  switch (logStatusTone(text)) {
    case "success":
      return "text-[var(--gpio-signal)]";
    case "accent":
      return "text-[var(--gpio-soft)]";
    default:
      return "text-secondary";
  }
}
