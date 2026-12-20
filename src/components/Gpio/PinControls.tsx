import { Power, RotateCcw, Zap } from "lucide-react";
import type { HeaderPin } from "../../types/gpio";
import type { Bench } from "./useGpioBench";

function Controls({ bench, pin }: { bench: Bench; pin: HeaderPin }) {
  if (pin.kind !== "gpio")
    return (
      <span>
        {pin.number === 1 ? "Use the OTG switch to control this rail." : "Reference only"}
      </span>
    );
  const name = pin.name;
  const state = bench.pins[name];
  if (!state) return <span>Refresh to read the pin mode.</span>;
  const { mode, pull, value } = state;
  return (
    <>
      <div role="group" aria-label={name + " mode"}>
        {(["input", "output"] as const).map((m) => (
          <button
            key={m}
            aria-pressed={mode === m}
            disabled={bench.busy || mode === m}
            onClick={() => void bench.setMode(name, m)}
          >
            {m === "input" ? "IN" : "OUT"}
          </button>
        ))}
      </div>
      {mode === "other" && <span>Firmware mode. Choose IN or OUT to take control.</span>}
      {mode === "input" && (
        <>
          <div role="group" aria-label={name + " pull"} title="Only changes made here can be shown">
            <span>Pull{pull === null ? " —" : ""}</span>
            {(["no", "up", "down"] as const).map((p) => (
              <button
                key={p}
                aria-pressed={p === pull}
                disabled={bench.busy}
                onClick={() => void bench.setPull(name, p)}
              >
                {{ no: "None", up: "Up", down: "Down" }[p]}
              </button>
            ))}
          </div>
          <button
            disabled={bench.busy || (bench.playing && bench.watched.includes(name))}
            onClick={() => void bench.read([name])}
          >
            Read now
          </button>
        </>
      )}
      {mode === "output" && (
        <>
          <div role="group" aria-label={name + " output"}>
            <span>Drive</span>
            {([0, 1] as const).map((level) => (
              <button
                key={level}
                aria-pressed={value === level}
                disabled={bench.busy}
                onClick={() => void bench.drive(name, level)}
              >
                {level ? "HIGH" : "LOW"}
              </button>
            ))}
          </div>
          <button
            disabled={bench.busy}
            onClick={() => void bench.drive(name, "pulse")}
            title="Drive HIGH for 100 ms, then LOW"
          >
            <Zap size={12} />
            Pulse 100 ms
          </button>
        </>
      )}
    </>
  );
}

export function PinControls({
  bench,
  pin,
  onReset,
}: {
  bench: Bench;
  pin: HeaderPin | null;
  onReset: () => void;
}) {
  return (
    <section aria-label="Pin controls" className="bench-tools">
      <div className="bench-settings">
        {pin ? (
          <>
            <strong>
              <span className="bench-badge">{String(pin.number).padStart(2, "0")}</span>
              {pin.name}
            </strong>
            <Controls pin={pin} bench={bench} />
          </>
        ) : (
          <span>Select a pin for controls</span>
        )}
      </div>
      <div className="bench-power">
        <button
          disabled={bench.busy || bench.otg === null}
          aria-pressed={bench.otg ?? undefined}
          onClick={() => void bench.toggleOtg()}
        >
          <Power size={12} />
          OTG +5 V {bench.otg === null ? "—" : bench.otg ? "ON" : "OFF"}
        </button>
        <button disabled={bench.busy || bench.otg === null} onClick={onReset}>
          <RotateCcw size={12} />
          Reset all
        </button>
      </div>
    </section>
  );
}
