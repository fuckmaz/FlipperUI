import type { KeyboardEvent } from "react";
import { AlertTriangle, Eye, EyeOff, Zap } from "lucide-react";
import type {
  GpioMode,
  GpioObservedMode,
  GpioPinName,
  GpioPull,
  HeaderPin,
} from "../../types/gpio";
import { Sparkline } from "./Sparkline";
import { SHOW_ALT_HINTS } from "./gpioLayout";

interface PinCardProps {
  pin: HeaderPin;
  mode: GpioObservedMode;
  value: 0 | 1 | null;
  pull: GpioPull;
  watching: boolean;
  samples: ReadonlyArray<0 | 1>;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onSetMode: (mode: GpioMode) => void;
  onSetPull: (pull: GpioPull) => void;
  onWriteValue: (value: 0 | 1) => void;
  onToggleWatch: () => void;
  onReadNow: () => void;
  onPulse: () => void;
}

/**
 * One control card in the grid — a single RPC-controllable GPIO pin.
 *
 * The whole card selects the pin; the controls inside act on it directly.
 * Live-read (Watch + sparkline) and Pulse only appear on the selected card,
 * so the grid stays scannable while the pin in focus keeps every control the
 * old detail pane offered.
 */
export function PinCard({
  pin,
  mode,
  value,
  pull,
  watching,
  samples,
  selected,
  busy,
  onSelect,
  onSetMode,
  onSetPull,
  onWriteValue,
  onToggleWatch,
  onReadNow,
  onPulse,
}: PinCardProps) {
  const name = pin.name as GpioPinName;
  const level = levelChip(value);

  // Only act on keys aimed at the card itself — Enter on an inner control
  // bubbles up here and must not be swallowed as a second selection.
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    onSelect();
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      aria-label={`${pin.name} — ${pin.alt}`}
      onClick={onSelect}
      onKeyDown={handleKeyDown}
      className={[
        "flex cursor-pointer flex-col gap-2.5 rounded-[10px] border p-3 transition-colors",
        selected
          ? "border-accent bg-[#191308] shadow-[0_0_0_1px_rgba(255,131,0,0.35)]"
          : "border-border-subtle bg-[#141416] hover:border-flipper",
      ].join(" ")}
    >
      <div className="flex items-center gap-2">
        <span className="terminal-font text-[13px] font-bold text-primary">
          {pin.name}
        </span>
        {/* `—` is the placeholder for "no alternate function" in HEADER_PINS —
            rendering it would read as a broken hint, so drop it. */}
        {SHOW_ALT_HINTS && pin.alt !== "—" && (
          <span className="truncate text-[9px] uppercase tracking-[0.03em] text-muted">
            {pin.alt}
          </span>
        )}
        <span className="flex-1" />
        {/* Watch runs from the selected card but keeps polling once the
            selection moves on — mark it so it is never invisible. */}
        {watching && (
          <span title="Live read active" className="shrink-0 text-accent">
            <Eye size={10} />
          </span>
        )}
        <span
          className={[
            "shrink-0 rounded border px-1.5 py-0.5 terminal-font text-[9px]",
            level.className,
          ].join(" ")}
        >
          {level.text}
        </span>
      </div>

      <div
        role="radiogroup"
        aria-label={`${name} direction`}
        className="inline-flex self-start rounded-[7px] bg-surface p-[2px]"
      >
        <SegmentButton
          label="IN"
          active={mode === "input"}
          disabled={busy}
          onClick={() => onSetMode("input")}
        />
        <SegmentButton
          label="OUT"
          active={mode === "output"}
          disabled={busy}
          onClick={() => onSetMode("output")}
        />
      </div>

      {mode === "output" && (
        <button
          type="button"
          onClick={() => onWriteValue(value === 1 ? 0 : 1)}
          disabled={busy}
          aria-pressed={value === 1}
          className={[
            "flex w-full items-center justify-center gap-2.5 rounded-lg border p-[13px] terminal-font text-[16px] font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            value === 1
              ? "border-success/40 bg-success/10 text-success hover:bg-success/20"
              : "border-flipper bg-[#1a1a1d] text-secondary hover:bg-elevated hover:text-primary",
          ].join(" ")}
        >
          {value === 1 ? "HIGH" : value === 0 ? "LOW" : "—"}
          <span className="text-[9px] font-normal uppercase tracking-[0.04em] text-muted">
            tap to flip
          </span>
        </button>
      )}

      {mode === "input" && (
        <div role="radiogroup" aria-label={`${name} pull`} className="flex gap-1">
          <PullButton
            label="None"
            active={pull === "no"}
            disabled={busy}
            onClick={() => onSetPull("no")}
          />
          <PullButton
            label="Up"
            active={pull === "up"}
            disabled={busy}
            onClick={() => onSetPull("up")}
          />
          <PullButton
            label="Down"
            active={pull === "down"}
            disabled={busy}
            onClick={() => onSetPull("down")}
          />
        </div>
      )}

      {mode === "other" && (
        <div className="flex items-start gap-1.5 rounded border border-warning/30 bg-warning/10 px-2 py-1.5 text-[9px] leading-snug text-warning">
          <AlertTriangle size={11} className="mt-px shrink-0" />
          <span>
            The firmware owns this pin. Choose IN or OUT to take control of it.
          </span>
        </div>
      )}

      {selected && mode === "input" && (
        <div className="flex flex-col gap-2 border-t border-border-subtle pt-2">
          <div className="flex items-center gap-1.5">
            <SmallButton
              active={watching}
              disabled={busy}
              onClick={onToggleWatch}
            >
              {watching ? <EyeOff size={11} /> : <Eye size={11} />}
              {watching ? "Stop" : "Watch"}
            </SmallButton>
            <SmallButton
              disabled={busy || watching}
              title={watching ? "Disable Watch to read manually" : "Read once"}
              onClick={onReadNow}
            >
              Read now
            </SmallButton>
            {watching && (
              <span className="ml-auto text-[9px] uppercase tracking-wide text-muted">
                live
              </span>
            )}
          </div>
          <div className="text-muted">
            <Sparkline samples={samples} height={22} />
          </div>
        </div>
      )}

      {selected && mode === "output" && (
        <div className="border-t border-border-subtle pt-2">
          <SmallButton
            disabled={busy}
            title="Drive HIGH for 100 ms, then LOW"
            onClick={onPulse}
          >
            <Zap size={11} />
            Pulse 100 ms
          </SmallButton>
        </div>
      )}
    </div>
  );
}

// ── Card primitives ─────────────────────────────────────────────────────────

function SegmentButton({
  label,
  active,
  disabled,
  onClick,
}: {
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      disabled={disabled}
      onClick={onClick}
      className={[
        "rounded-[5px] px-3 py-1 text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        active
          ? "bg-accent/15 text-accent"
          : "text-secondary hover:text-primary",
      ].join(" ")}
    >
      {label}
    </button>
  );
}

function PullButton({
  label,
  active,
  disabled,
  onClick,
}: {
  label: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      disabled={disabled}
      onClick={onClick}
      className={[
        "flex-1 rounded-[5px] border border-border-subtle p-[5px] text-[10px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        active
          ? "bg-accent/15 text-accent"
          : "text-secondary hover:text-primary hover:bg-elevated",
      ].join(" ")}
    >
      {label}
    </button>
  );
}

function SmallButton({
  children,
  active,
  disabled,
  title,
  onClick,
}: {
  children: React.ReactNode;
  active?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={[
        "inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        active
          ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/20"
          : "border-border-subtle bg-surface text-secondary hover:bg-elevated hover:text-primary",
      ].join(" ")}
    >
      {children}
    </button>
  );
}

/** Right-aligned level chip in the card header. */
function levelChip(value: 0 | 1 | null): { text: string; className: string } {
  if (value === 1) {
    return {
      text: "HIGH",
      className: "border-success/40 bg-success/10 text-success",
    };
  }
  if (value === 0) {
    return { text: "LOW", className: "border-flipper bg-surface text-secondary" };
  }
  return { text: "—", className: "border-flipper bg-surface text-muted" };
}
