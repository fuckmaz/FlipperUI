import { useState } from "react";
import { useFlipperStore } from "../../store/useFlipperStore";
import { deviceTelemetry } from "../../lib/deviceTelemetry";
import { HEADER_PINS, type HeaderPin } from "../../types/gpio";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { ActionLog } from "./ActionLog";
import { GpioTopBar } from "./GpioTopBar";
import { EmptyChannel, PinCard } from "./PinCard";
import { PinControls } from "./PinControls";
import { PinHeader } from "./PinHeader";
import { CHANNELS } from "./gpioLayout";
import { savedFinish, saveFinish, shellFor, type Finish } from "../../lib/deviceFinish";
import { useGpioBench } from "./useGpioBench";
import "./watchBench.css";

export function GpioView() {
  // App mounts a new view for each connection, including a same-device reconnect.
  const info = useFlipperStore((s) => s.deviceInfo);
  const [finish, setFinish] = useState(
    () =>
      savedFinish(info?.hardware_uid) ??
      shellFor(deviceTelemetry.getSnapshot().deviceInfo?.hardware_color, info?.hardware_name),
  );
  const [selected, setSelected] = useState<HeaderPin | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [full, setFull] = useState(false);
  const bench = useGpioBench();
  const { watched, playing, pins, busy } = bench;

  const selectFinish = (next: Finish) => {
    setFinish(next);
    if (info?.hardware_uid) saveFinish(next, info.hardware_uid);
  };
  function choose(pin: HeaderPin) {
    setSelected(pin);
    setFull(false);
    if (pin.kind !== "gpio" || pins[pin.name]?.mode !== "input" || busy) return;
    if (watched.length === CHANNELS && !watched.includes(pin.name)) setFull(true);
    else bench.toggle(pin.name);
  }

  const next = HEADER_PINS.find(
    (pin) => pin.kind === "gpio" && pins[pin.name]?.mode === "input" && !watched.includes(pin.name),
  );
  const focused = HEADER_PINS.find((pin) => pin.number === hover) ?? selected;
  const status = focused?.kind === "gpio" ? pins[focused.name] : undefined;
  const detail =
    status?.mode === "output"
      ? "last drive"
      : status?.mode === "other"
        ? "firmware mode"
        : status?.mode === "input"
          ? playing && watched.includes(status.pin)
            ? "live input"
            : "last sample"
          : null;
  const hint =
    full && watched.length === CHANNELS
      ? "Remove a channel before adding another input."
      : focused
        ? `Pin ${focused.number} · ${focused.name} · ${focused.role}${detail ? " · " + detail : ""}`
        : busy
          ? "Updating GPIO…"
          : watched.length && !playing
            ? "Play to sample. Select an input to add or remove a channel."
            : next
              ? "Select an input to add or remove a channel."
              : "Select a pin to inspect its mode.";

  return (
    <main className="gpio-bench" data-finish={finish} aria-label="GPIO Watch bench">
      <GpioTopBar bench={bench} finish={finish} onFinish={selectFinish} />
      {bench.error && (
        <div role="alert" className="bench-error">
          {bench.error} Refresh to check the device state.
        </div>
      )}
      <div className="bench-body">
        <div className="bench-legend">
          <span>
            <b>{playing ? "Live" : "Paused"}</b> · {watched.length} / {CHANNELS}
          </span>
          <span>
            <b>1</b> High
          </span>
          <span>0 Low</span>
          <span>— No reading</span>
          <span>⏚ Ground</span>
        </div>
        <PinHeader
          finish={finish}
          pins={pins}
          otg={bench.otg}
          watched={watched}
          selected={selected}
          highlight={hover}
          onHighlight={setHover}
          onSelect={choose}
        />
        <div className="bench-hint" role="status">
          {hint}
        </div>
        <div className="bench-cards">
          {watched.map((name) => {
            const pin = HEADER_PINS.find((p) => p.kind === "gpio" && p.name === name);
            const state = pins[name];
            if (!pin || !state) return null;
            return (
              <PinCard
                key={name}
                pin={pin}
                state={state}
                busy={busy}
                highlight={hover === pin.number}
                onHighlight={setHover}
                onInspect={() => {
                  setFull(false);
                  setSelected(pin);
                }}
                onRemove={() => {
                  setFull(false);
                  setHover(null);
                  bench.toggle(name);
                }}
              />
            );
          })}
          {Array.from({ length: CHANNELS - watched.length }, (_, i) => (
            <EmptyChannel
              key={i}
              disabled={busy || !next}
              onChoose={() => {
                document
                  .querySelector<HTMLButtonElement>(`.bench-pin[data-pin="${next?.number}"]`)
                  ?.focus();
              }}
            />
          ))}
        </div>
        <PinControls bench={bench} pin={selected} onReset={() => setConfirming(true)} />
        <details className="bench-log">
          <summary>
            Activity <span>{bench.log[0]?.text}</span>
          </summary>
          <ActionLog entries={bench.log} />
        </details>
      </div>
      {confirming && (
        <ConfirmDialog
          title="Reset all GPIO pins?"
          message="All eight controllable pins will be set to INPUT with no pull. Any drives in progress will stop."
          confirmLabel="Reset"
          cancelLabel="Cancel"
          destructive
          onConfirm={() => {
            setConfirming(false);
            setFull(false);
            void bench.reset();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </main>
  );
}
