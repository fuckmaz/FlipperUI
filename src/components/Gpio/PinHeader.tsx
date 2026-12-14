import type { CSSProperties } from "react";
import {
  HEADER_PINS,
  type GpioPinName,
  type HeaderPin,
} from "../../types/gpio";
import { FlipperFrame } from "./FlipperFrame";
import {
  BANK_GAP,
  BANK_GAP_AFTER_PIN,
  OCTAGON_CLIP_PATH,
  PAD_SHAPE,
} from "./gpioLayout";

/** Live level for each of the 8 RPC pins, keyed by pin name. */
export type PinValueMap = Partial<Record<GpioPinName, 0 | 1 | null>>;

interface PinHeaderProps {
  selectedPin: number;
  onSelect: (pinNumber: number) => void;
  values: PinValueMap;
  /** OTG state — drives the pad on pin 1. */
  otg: boolean;
}

/**
 * The board: all 18 header pins in physical order, seated on the Flipper's
 * top-view body outline. Each pin column is a button that selects the pin.
 *
 * A gap `BANK_GAP` pin-widths wide separates pins 8 and 9, matching the two
 * physical banks on the device.
 */
export function PinHeader({
  selectedPin,
  onSelect,
  values,
  otg,
}: PinHeaderProps) {
  return (
    <div className="w-full max-w-[680px]">
      <div className="mb-2.5 text-[11px] uppercase tracking-[0.06em] text-muted">
        GPIO header · top view · click a pin to configure
      </div>

      <div className="relative overflow-hidden rounded-xl border border-border-subtle bg-[#0d0d0f]">
        {/* Chassis backdrop — inherits `text-dim` so it reads as a faint outline. */}
        <FlipperFrame className="absolute inset-0 h-full w-full text-dim" />

        {/* Percentage padding keeps the pins seated low on the body at any width. */}
        <div className="relative flex items-start gap-[3px] px-3 pt-[16%] pb-[7%]">
          {HEADER_PINS.map((pin) => (
            <PinColumnItem
              key={pin.number}
              pin={pin}
              selected={pin.number === selectedPin}
              onSelect={() => onSelect(pin.number)}
              value={
                pin.kind === "gpio"
                  ? (values[pin.name as GpioPinName] ?? null)
                  : null
              }
              otg={otg}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function PinColumnItem({
  pin,
  selected,
  onSelect,
  value,
  otg,
}: {
  pin: HeaderPin;
  selected: boolean;
  onSelect: () => void;
  value: 0 | 1 | null;
  otg: boolean;
}) {
  const look = padLook(pin, value, otg);

  // The column deliberately has no `min-w-0`: it must never shrink below its
  // 24px pad, or pads overlap once the bank gap has been squeezed flat.
  return (
    <>
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? "true" : undefined}
        aria-label={`Pin ${pin.number}, ${pin.name}, ${pin.alt}`}
        title={`${pin.number} · ${pin.name} · ${pin.alt}`}
        className={[
          "flex flex-1 flex-col items-center gap-[5px] rounded-[7px] px-px py-[5px] transition-colors",
          selected ? "bg-accent/[0.07]" : "hover:bg-primary/[0.04]",
        ].join(" ")}
      >
        <span className="terminal-font text-[8px] text-dim">{pin.number}</span>
        <span
          aria-hidden
          className={[
            "flex h-6 w-6 shrink-0 items-center justify-center border font-bold terminal-font text-[9px] transition-colors",
            look.className,
            selected ? "outline outline-1 outline-offset-2 outline-accent" : "",
          ].join(" ")}
          style={padShapeStyle(look.hasRing)}
        >
          {look.glyph}
        </span>
        <span
          className={[
            "max-w-full truncate terminal-font text-[8px]",
            pin.kind === "gpio" ? "text-primary" : "text-secondary",
          ].join(" ")}
        >
          {pin.name}
        </span>
      </button>

      {pin.number === BANK_GAP_AFTER_PIN && (
        <span aria-hidden className="min-w-0" style={{ flex: BANK_GAP }} />
      )}
    </>
  );
}

interface PadLook {
  glyph: string;
  /** Fill, glyph colour and border colour. */
  className: string;
  /** Whether this state draws a visible ring — see `padShapeStyle`. */
  hasRing: boolean;
}

/** Map a pin's kind and live level onto the pad's appearance. */
function padLook(pin: HeaderPin, value: 0 | 1 | null, otg: boolean): PadLook {
  if (pin.kind === "gpio") {
    if (value === 1) {
      return {
        glyph: "1",
        className:
          "bg-accent text-black border-transparent shadow-[0_0_10px_rgba(255,131,0,0.55)]",
        hasRing: false,
      };
    }
    if (value === 0) {
      return {
        glyph: "0",
        className: "bg-surface text-accent border-accent/60",
        hasRing: true,
      };
    }
    return {
      glyph: "–",
      className: "bg-surface text-muted border-dim",
      hasRing: true,
    };
  }

  if (pin.kind === "power") {
    // Pin 1 is the OTG-switched +5 V rail; pin 9 is the always-live +3V3.
    if (pin.number === 1) {
      return otg
        ? {
            glyph: "5V",
            className:
              "bg-success text-black border-transparent shadow-[0_0_10px_rgba(74,222,128,0.5)]",
            hasRing: false,
          }
        : {
            glyph: "5V",
            className: "bg-surface text-success border-success/40",
            hasRing: true,
          };
    }
    return {
      glyph: "3V",
      className: "bg-success text-black border-transparent",
      hasRing: false,
    };
  }

  if (pin.kind === "ground") {
    return {
      glyph: "G",
      className: "bg-surface text-muted border-flipper",
      hasRing: true,
    };
  }

  // Debug, I²C and 1-Wire — firmware-owned, no glyph.
  return {
    glyph: "",
    className: "bg-surface text-secondary border-flipper",
    hasRing: true,
  };
}

/**
 * Geometry for the configured pad shape.
 *
 * `clip-path` removes the element's border, so the octagon draws its ring as an
 * inset shadow in the glyph colour instead. States without a ring (any filled
 * pad) render none — their glyph is black and would draw a black outline.
 */
function padShapeStyle(hasRing: boolean): CSSProperties {
  if (PAD_SHAPE === "circle") {
    return { borderRadius: 999, borderWidth: 1.5 };
  }
  if (PAD_SHAPE === "octagon") {
    return {
      clipPath: OCTAGON_CLIP_PATH,
      borderWidth: 0,
      boxShadow: hasRing ? "inset 0 0 0 1.5px currentColor" : undefined,
    };
  }
  return { borderRadius: 4, borderWidth: 1 };
}
