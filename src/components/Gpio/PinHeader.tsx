import { HEADER_PINS, type HeaderPin, type GpioPinName } from "../../types/gpio";
import { socketCenter, type PinMap } from "./gpioLayout";
import type { Finish } from "../../lib/deviceFinish";
import ivory from "./shell-ivory.svg";
import black from "./shell-black.svg";
import transparent from "./shell-transparent.svg";

const shells = { Ivory: ivory, Black: black, Transparent: transparent };

interface Props {
  finish: Finish;
  pins: PinMap;
  otg: boolean | null;
  watched: GpioPinName[];
  selected: HeaderPin | null;
  highlight: number | null;
  onSelect: (pin: HeaderPin) => void;
  onHighlight: (n: number | null) => void;
}

export function PinHeader({
  finish,
  pins,
  otg,
  watched,
  selected,
  highlight,
  onSelect,
  onHighlight,
}: Props) {
  return (
    <div className="bench-stage">
      <div
        className="bench-device"
        role="group"
        aria-label="Flipper Zero top view, pin 1 on the left"
      >
        <img src={shells[finish]} width={1000} height={351} alt="" draggable={false} />
        {HEADER_PINS.map((pin) => {
          const state = pin.kind === "gpio" ? pins[pin.name] : undefined;
          const input = state?.mode === "input";
          const watching = pin.kind === "gpio" && watched.includes(pin.name);
          const value = state?.value;
          const otgState = pin.number === 1 && otg !== null ? (otg ? "ON" : "OFF") : null;
          const level = value == null ? "unknown" : value ? "high" : "low";
          const mode = input
            ? "input, last sample " + level
            : state?.mode === "output"
              ? "output, last drive " + level
              : state
                ? "firmware mode"
                : pin.kind === "gpio"
                  ? "unavailable"
                  : otgState
                    ? "OTG " + otgState
                    : "reference only";
          const description = `Pin ${pin.number}, ${pin.name}, ${pin.role}, ${mode}`;
          return (
            <button
              key={pin.number}
              type="button"
              className="bench-pin"
              style={{ left: `${socketCenter(pin.number) / 10}%` }}
              data-pin={pin.number}
              aria-label={description}
              title={description}
              aria-pressed={input ? watching : undefined}
              data-selected={selected?.number === pin.number}
              data-hover={highlight === pin.number}
              data-high={value === 1 || otgState === "ON"}
              data-fixed={!state || state.mode === "other"}
              onMouseEnter={() => onHighlight(pin.number)}
              onMouseLeave={() => onHighlight(null)}
              onFocus={() => onHighlight(pin.number)}
              onBlur={() => onHighlight(null)}
              onClick={() => onSelect(pin)}
            >
              <span>{pin.label}</span>
              <i className="bench-hole" />
              <span className="bench-number">{pin.number}</span>
              <span className="bench-value">
                {value ?? otgState ?? (pin.kind === "ground" ? "⏚" : "—")}
              </span>
              {state?.mode === "output" && <span className="bench-out">OUT</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
