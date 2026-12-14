import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFlipperStore } from "../../store/useFlipperStore";
import {
  gpioPulsePin,
  gpioReadPin,
  gpioSetMode,
  gpioSetOtg,
  gpioSetPull,
  gpioSnapshot,
  gpioWritePin,
} from "../../lib/tauri";
import {
  HEADER_PINS,
  RPC_GPIO_PINS,
  type GpioMode,
  type GpioObservedMode,
  type GpioPinName,
  type GpioPull,
} from "../../types/gpio";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import flipperOutlineUrl from "../../assets/flipper-logo.svg";
import { ActionLog } from "./ActionLog";
import { GpioLegend } from "./GpioLegend";
import { GpioTopBar } from "./GpioTopBar";
import { PinCard } from "./PinCard";
import { PinHeader, type PinValueMap } from "./PinHeader";
import {
  appendBoundedGpioSample,
  type GpioSample,
} from "./gpioHistory";
import { CARD_COLUMNS, LOG_LIMIT } from "./gpioLayout";
import {
  appendBoundedLogEntry,
  createLogEntry,
  type GpioLogEntry,
} from "./gpioLog";

const SAMPLE_HISTORY = 50;
const DEFAULT_POLL_MS = 250;
const BLE_POLL_FLOOR_MS = 500;

/** The 8 RPC-controllable pins, in physical header order — one card each. */
const RPC_PIN_CARDS = HEADER_PINS.filter((p) => p.kind === "gpio");

/** Per-pin RPC state mirrored from `gpio_snapshot` and live edits. */
interface RpcPinUiState {
  mode: GpioObservedMode;
  value: 0 | 1 | null;
  /** Frontend-only: last pull value we sent. Defaults to "no". */
  pull: GpioPull;
  /** Whether the user has enabled Watch mode on this pin. */
  watching: boolean;
}

type RpcPinMap = Record<GpioPinName, RpcPinUiState>;
type GpioSampleMap = Record<GpioPinName, GpioSample[]>;

const emptyPinMap = (): RpcPinMap =>
  Object.fromEntries(
    RPC_GPIO_PINS.map((pin) => [
      pin,
      {
        mode: "other" as GpioObservedMode,
        value: null,
        pull: "no" as GpioPull,
        watching: false,
      },
    ]),
  ) as RpcPinMap;

const emptySampleMap = (): GpioSampleMap =>
  Object.fromEntries(
    RPC_GPIO_PINS.map((pin) => [pin, [] as GpioSample[]]),
  ) as GpioSampleMap;

/**
 * Main GPIO view.
 *
 * Layout:
 *   ┌──────────── top bar (OTG chip · poll slider · reset · refresh) ────────────┐
 *   ├────────────────────────── pin header (board) ──────────────────────────────┤
 *   │  18 pads on the Flipper's top-view outline, click to select                │
 *   ├────────────────────────── controllable pins ───────────────────────────────┤
 *   │  grid of 8 control cards — mode, level, pull; live read on the selected    │
 *   ├──────────────── legend ─────────────────┬────── recent activity ───────────┤
 *   └─────────────────────────────────────────┴──────────────────────────────────┘
 *
 * State lives entirely in this component — the Zustand store is only used to
 * read connection status. Sample history is immutable state so every poll,
 * including a repeated value, advances the sparkline deterministically.
 */
export function GpioView() {
  const isConnected = useFlipperStore((s) => s.isConnected);
  const connectionKind = useFlipperStore((s) => s.connectionKind);

  const [pins, setPins] = useState<RpcPinMap>(emptyPinMap);
  const [otg, setOtg] = useState<boolean>(false);
  const [selectedPin, setSelectedPin] = useState<number>(2); // PA7
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingReset, setConfirmingReset] = useState<boolean>(false);
  const [pollIntervalMs, setPollIntervalMs] = useState<number>(DEFAULT_POLL_MS);
  // Recent-activity log — newest first, shared across every pin.
  const [log, setLog] = useState<GpioLogEntry[]>([]);

  /** Record one completed action in the shared activity log. */
  const pushLog = useCallback((text: string) => {
    setLog((prev) =>
      appendBoundedLogEntry(prev, createLogEntry(text), LOG_LIMIT),
    );
  }, []);

  // Immutable per-pin history makes repeated samples observable to React.
  const [samples, setSamples] = useState<GpioSampleMap>(emptySampleMap);
  // Mounted-flag for sequencing teardown of async loops.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // BLE floor — the slider is clamped to ≥ 500ms when over BLE.
  const minPollMs = connectionKind === "ble" ? BLE_POLL_FLOOR_MS : 100;
  const pollFloorReason =
    connectionKind === "ble"
      ? "BLE bandwidth is limited — polling below 500 ms is disabled to keep the link responsive."
      : null;

  // Clamp the slider value up if the floor moves (e.g. user just connected
  // over BLE while the slider was at 100 ms).
  useEffect(() => {
    if (pollIntervalMs < minPollMs) setPollIntervalMs(minPollMs);
  }, [minPollMs, pollIntervalMs]);

  // ── Snapshot (initial + Refresh) ──────────────────────────────────────────

  const applySnapshot = useCallback(
    (next: Awaited<ReturnType<typeof gpioSnapshot>>) => {
      setPins((prev) => {
        const updated: RpcPinMap = { ...prev };
        for (const p of next.pins) {
          const previous = prev[p.pin];
          updated[p.pin] = {
            ...previous,
            mode: p.mode,
            value: p.value,
          };
        }
        return updated;
      });
      setSamples((prev) => {
        const updated: GpioSampleMap = { ...prev };
        for (const p of next.pins) {
          // Seed history with the snapshot value so the sparkline isn't
          // blank on first render.
          updated[p.pin] = p.value === null ? [] : [p.value];
        }
        return updated;
      });
      setOtg(next.otg);
    },
    [],
  );

  const refresh = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const snap = await gpioSnapshot();
      if (!mountedRef.current) return;
      applySnapshot(snap);
      pushLog("Snapshot loaded");
    } catch (e) {
      if (mountedRef.current) {
        setError(`Snapshot failed: ${errMsg(e)}`);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [applySnapshot, pushLog]);

  useEffect(() => {
    if (!isConnected) {
      // Clear everything on disconnect — no stale state when the user
      // reconnects.
      setPins(emptyPinMap());
      setSamples(emptySampleMap());
      setOtg(false);
      setError(null);
      setLog([]);
      return;
    }
    void refresh();
  }, [isConnected, refresh]);

  // ── Polling for watched INPUT pins ────────────────────────────────────────

  // Recompute the watched set on every render — cheap, ≤8 entries.
  const watchedPins = useMemo<GpioPinName[]>(
    () =>
      RPC_GPIO_PINS.filter(
        (p) => pins[p].watching && pins[p].mode === "input",
      ),
    [pins],
  );

  // Stash the latest watched-list in a ref so the interval callback always
  // reads it without needing to re-create the timer on each pin toggle.
  const watchedRef = useRef<GpioPinName[]>(watchedPins);
  useEffect(() => {
    watchedRef.current = watchedPins;
  }, [watchedPins]);

  useEffect(() => {
    if (!isConnected) return;
    if (watchedPins.length === 0) return;

    let cancelled = false;
    let busyTick = false;

    const tick = async () => {
      if (cancelled || busyTick) return;
      busyTick = true;
      try {
        for (const pin of watchedRef.current) {
          if (cancelled) break;
          try {
            const v = await gpioReadPin(pin);
            if (cancelled || !mountedRef.current) break;
            setSamples((prev) => ({
              ...prev,
              [pin]: appendBoundedGpioSample(
                prev[pin],
                v,
                SAMPLE_HISTORY,
              ),
            }));
            setPins((prev) => {
              if (prev[pin].value === v) return prev;
              return {
                ...prev,
                [pin]: { ...prev[pin], value: v },
              };
            });
          } catch (e) {
            if (!cancelled && mountedRef.current) {
              setError(`Read ${pin} failed: ${errMsg(e)}`);
            }
          }
        }
      } finally {
        busyTick = false;
      }
    };

    // Fire one immediately so the user gets a sample without waiting an
    // entire interval, then poll.
    void tick();
    const id = window.setInterval(() => void tick(), pollIntervalMs);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [isConnected, watchedPins, pollIntervalMs]);

  // ── Mutation helpers ──────────────────────────────────────────────────────

  const handleSetMode = useCallback(
    async (pin: GpioPinName, mode: GpioMode) => {
      setBusy(true);
      setError(null);
      try {
        await gpioSetMode(pin, mode);
        if (!mountedRef.current) return;
        // Firmware drives a newly configured OUTPUT low. INPUT can be sampled
        // immediately, but keep it unknown until that read completes.
        const initialValue: 0 | null = mode === "output" ? 0 : null;
        setPins((prev) => ({
          ...prev,
          [pin]: {
            ...prev[pin],
            mode,
            value: initialValue,
            // Switching to OUTPUT — turn Watch off; switching to INPUT —
            // leave Watch where the user had it.
            watching: mode === "output" ? false : prev[pin].watching,
          },
        }));

        if (mode === "input") {
          try {
            const value = await gpioReadPin(pin);
            if (!mountedRef.current) return;
            setPins((prev) => ({
              ...prev,
              [pin]: { ...prev[pin], value },
            }));
            setSamples((prev) => ({ ...prev, [pin]: [value] }));
          } catch (e) {
            if (mountedRef.current) {
              setError(
                `Set ${pin} to INPUT, but its initial read failed: ${errMsg(e)}`,
              );
            }
          }
        }
        pushLog(`Set ${pin} ${mode.toUpperCase()}`);
      } catch (e) {
        if (mountedRef.current) {
          setError(`Set mode failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handleSetPull = useCallback(
    async (pin: GpioPinName, pull: GpioPull) => {
      setBusy(true);
      setError(null);
      try {
        await gpioSetPull(pin, pull);
        if (!mountedRef.current) return;
        setPins((prev) => ({ ...prev, [pin]: { ...prev[pin], pull } }));
        pushLog(
          `${
            pull === "no" ? "Pull none" : pull === "up" ? "Pull-up" : "Pull-down"
          } ${pin}`,
        );
      } catch (e) {
        if (mountedRef.current) {
          setError(`Set pull failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handleWriteValue = useCallback(
    async (pin: GpioPinName, value: 0 | 1) => {
      setBusy(true);
      setError(null);
      try {
        await gpioWritePin(pin, value);
        if (!mountedRef.current) return;
        setPins((prev) => ({ ...prev, [pin]: { ...prev[pin], value } }));
        pushLog(`Set ${pin} OUTPUT ${value === 1 ? "HIGH" : "LOW"}`);
      } catch (e) {
        if (mountedRef.current) {
          setError(`Write ${pin} failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handlePulse = useCallback(
    async (pin: GpioPinName) => {
      setBusy(true);
      setError(null);
      try {
        await gpioPulsePin(pin, 100);
        if (!mountedRef.current) return;
        setPins((prev) => ({ ...prev, [pin]: { ...prev[pin], value: 0 } }));
        pushLog(`Pulse ${pin} 100 ms`);
      } catch (e) {
        if (mountedRef.current) {
          setError(`Pulse ${pin} failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handleReadNow = useCallback(
    async (pin: GpioPinName) => {
      setBusy(true);
      setError(null);
      try {
        const v = await gpioReadPin(pin);
        if (!mountedRef.current) return;
        setSamples((prev) => ({
          ...prev,
          [pin]: appendBoundedGpioSample(prev[pin], v, SAMPLE_HISTORY),
        }));
        setPins((prev) => ({ ...prev, [pin]: { ...prev[pin], value: v } }));
        pushLog(`Read ${pin} ${v}`);
      } catch (e) {
        if (mountedRef.current) {
          setError(`Read ${pin} failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handleToggleWatch = useCallback((pin: GpioPinName) => {
    setPins((prev) => ({
      ...prev,
      [pin]: { ...prev[pin], watching: !prev[pin].watching },
    }));
  }, []);

  const handleToggleOtg = useCallback(
    async (next: boolean) => {
      setBusy(true);
      setError(null);
      try {
        await gpioSetOtg(next);
        if (!mountedRef.current) return;
        setOtg(next);
        pushLog(`OTG +5V ${next ? "ON" : "OFF"}`);
      } catch (e) {
        if (mountedRef.current) {
          setError(`OTG ${next ? "on" : "off"} failed: ${errMsg(e)}`);
        }
      } finally {
        if (mountedRef.current) setBusy(false);
      }
    },
    [pushLog],
  );

  const handleResetAll = useCallback(async () => {
    setConfirmingReset(false);
    setBusy(true);
    setError(null);
    try {
      // Sequential — same serial mutex on the Rust side, predictable error
      // attribution.
      for (const pin of RPC_GPIO_PINS) {
        await gpioSetMode(pin, "input");
        await gpioSetPull(pin, "no");
      }
      if (!mountedRef.current) return;
      setPins((prev) => {
        const updated: RpcPinMap = { ...prev };
        for (const pin of RPC_GPIO_PINS) {
          updated[pin] = {
            ...prev[pin],
            mode: "input",
            pull: "no",
            watching: false,
          };
        }
        return updated;
      });
      pushLog("Reset all pins");
      // Re-snapshot so the pads reflect what the now-input pins are floating
      // at.
      const snap = await gpioSnapshot();
      if (!mountedRef.current) return;
      applySnapshot(snap);
    } catch (e) {
      if (mountedRef.current) {
        setError(`Reset failed: ${errMsg(e)}`);
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [applySnapshot, pushLog]);

  // Live levels for the header pads — keep this above any early returns so the
  // Hook order stays stable when the connection drops.
  const padValues = useMemo<PinValueMap>(() => {
    const out: PinValueMap = {};
    for (const pin of RPC_GPIO_PINS) {
      out[pin] = pins[pin].value;
    }
    return out;
  }, [pins]);

  // ── Render ────────────────────────────────────────────────────────────────

  if (!isConnected) {
    return <DisconnectedEmptyState />;
  }

  const selected =
    HEADER_PINS.find((p) => p.number === selectedPin) ?? HEADER_PINS[1];

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <GpioTopBar
        otg={otg}
        busy={busy}
        onToggleOtg={() => void handleToggleOtg(!otg)}
        onResetAll={() => setConfirmingReset(true)}
        onRefresh={() => void refresh()}
        pollIntervalMs={pollIntervalMs}
        onPollIntervalChange={setPollIntervalMs}
        minPollMs={minPollMs}
        pollFloorReason={pollFloorReason}
      />

      {error && (
        <div className="shrink-0 px-3 py-1.5 text-[11px] text-danger bg-danger/10 border-b border-danger/20">
          {error}
        </div>
      )}

      <main className="flex-1 min-h-0 overflow-y-auto bg-app">
        <div className="flex flex-col gap-[22px] px-6 py-[22px]">
          <div className="flex flex-col items-center">
            <PinHeader
              selectedPin={selectedPin}
              onSelect={setSelectedPin}
              values={padValues}
              otg={otg}
            />
            {/* Non-controllable pins have no card — surface their note here. */}
            {selected.kind !== "gpio" && (
              <p className="mt-2.5 max-w-[680px] text-center text-[11px] text-muted">
                <span className="terminal-font text-secondary">
                  {selected.name}
                </span>{" "}
                — {selected.note ?? "Not controllable from this view."}
              </p>
            )}
          </div>

          <section>
            <div className="mb-3 flex items-baseline gap-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-secondary">
                Controllable pins
              </h3>
              <span className="text-[11px] text-dim">
                8 RPC pins · INPUT / OUTPUT
              </span>
            </div>
            <div
              className="grid gap-3"
              style={{
                gridTemplateColumns: `repeat(${CARD_COLUMNS}, minmax(0, 1fr))`,
              }}
            >
              {RPC_PIN_CARDS.map((pin) => {
                const name = pin.name as GpioPinName;
                const state = pins[name];
                return (
                  <PinCard
                    key={pin.number}
                    pin={pin}
                    mode={state.mode}
                    value={state.value}
                    pull={state.pull}
                    watching={state.watching}
                    samples={samples[name]}
                    selected={selectedPin === pin.number}
                    busy={busy}
                    onSelect={() => setSelectedPin(pin.number)}
                    onSetMode={(m) => void handleSetMode(name, m)}
                    onSetPull={(p) => void handleSetPull(name, p)}
                    onWriteValue={(v) => void handleWriteValue(name, v)}
                    onToggleWatch={() => handleToggleWatch(name)}
                    onReadNow={() => void handleReadNow(name)}
                    onPulse={() => void handlePulse(name)}
                  />
                );
              })}
            </div>
          </section>

          <div className="flex flex-wrap gap-[22px]">
            <GpioLegend />
            <ActionLog entries={log} />
          </div>
        </div>
      </main>

      {confirmingReset && (
        <ConfirmDialog
          title="Reset all GPIO pins?"
          message="All eight controllable pins will be set to INPUT with no pull. Any drives in progress will stop."
          confirmLabel="Reset"
          cancelLabel="Cancel"
          destructive
          onConfirm={() => void handleResetAll()}
          onCancel={() => setConfirmingReset(false)}
        />
      )}
    </div>
  );
}

// ── Disconnected empty state ─────────────────────────────────────────────────

function DisconnectedEmptyState() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-4 text-dim">
      <div
        aria-hidden
        className="text-elevated"
        style={{
          width: 240,
          height: 178,
          backgroundColor: "currentColor",
          WebkitMaskImage: `url(${flipperOutlineUrl})`,
          maskImage: `url(${flipperOutlineUrl})`,
          WebkitMaskRepeat: "no-repeat",
          maskRepeat: "no-repeat",
          WebkitMaskPosition: "center",
          maskPosition: "center",
          WebkitMaskSize: "contain",
          maskSize: "contain",
        }}
      />
      <p className="text-sm">Connect to your Flipper to use GPIO</p>
    </div>
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return String(e);
}
