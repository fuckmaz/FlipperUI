import { useCallback, useEffect, useRef, useState } from "react";
import {
  gpioPulsePin,
  gpioReadPin,
  gpioSetMode,
  gpioSetOtg,
  gpioSetPull,
  gpioSnapshot,
  gpioWritePin,
} from "../../lib/tauri";
import { useFlipperStore } from "../../store/useFlipperStore";
import { RPC_GPIO_PINS, type GpioMode, type GpioPinName, type GpioPull } from "../../types/gpio";
import { appendBoundedLogEntry, createLogEntry, type GpioLogEntry } from "./gpioLog";
import { appendBoundedGpioSample } from "./gpioHistory";
import {
  inputChannels,
  LOG_LIMIT,
  SAMPLE_HISTORY,
  toggleChannel,
  type PinMap,
  type PinState,
} from "./gpioLayout";

export function useGpioBench() {
  const isCurrent = useFlipperStore((s) => s.isCurrentSession);
  const ble = useFlipperStore((s) => s.connectionKind === "ble");
  const minPollMs = ble ? 500 : 100;
  const [pollMs, setPollMs] = useState(ble ? 500 : 250);
  const [pins, setPins] = useState<PinMap>({});
  const [otg, setOtg] = useState<boolean | null>(null);
  const [channels, setChannels] = useState<GpioPinName[] | null>(null);
  const watched = channels ?? [];
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [log, setLog] = useState<GpioLogEntry[]>([]);
  const mounted = useRef(false);
  const locked = useRef(false);
  const reading = useRef<Promise<void> | null>(null);
  const active = useCallback(() => mounted.current && isCurrent(), [isCurrent]);

  const patch = useCallback((pin: GpioPinName, update: Partial<PinState>) => {
    setPins((previous) => {
      const row = previous[pin];
      return row ? { ...previous, [pin]: { ...row, ...update } } : previous;
    });
  }, []);

  const snapshot = useCallback(
    async (reset = false) => {
      const next = await gpioSnapshot();
      if (!active()) return;
      const updated: PinMap = {};
      for (const state of next.pins) {
        const value = state.mode === "input" ? state.value : null;
        updated[state.pin] = {
          ...state,
          value,
          pull: reset ? "no" : null,
          history: value === null ? [] : [value],
        };
      }
      setPins(updated);
      setOtg(next.otg);
      setChannels((prev) => (reset ? [] : inputChannels(updated, prev)));
    },
    [active],
  );

  // A foreground request takes precedence over polling. Drain the one RPC
  // already on the wire and check session ownership again before writing.
  const run = useCallback(
    async (label: string, task: () => Promise<void>) => {
      if (locked.current || !active()) return;
      locked.current = true;
      setBusy(true);
      setError(null);
      try {
        if (reading.current) await reading.current;
        if (!active()) return;
        await task();
        if (active()) {
          const entry = createLogEntry(label);
          setLog((prev) => appendBoundedLogEntry(prev, entry, LOG_LIMIT));
        }
      } catch (e) {
        if (active()) {
          setPlaying(false);
          setError(`${label} failed. ${e instanceof Error ? e.message : String(e)}`);
        }
      } finally {
        locked.current = false;
        if (active()) setBusy(false);
      }
    },
    [active],
  );

  const refresh = useCallback(() => {
    setPlaying(false);
    void run("Refresh", async () => {
      try {
        await snapshot();
      } catch (e) {
        if (active()) {
          setPins({});
          setOtg(null);
          setChannels(null);
        }
        throw e;
      }
    });
  }, [active, run, snapshot]);

  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const sample = useCallback(
    async (pin: GpioPinName, valid: () => boolean) => {
      try {
        const value = await gpioReadPin(pin);
        if (!valid()) return;
        setPins((prev) => {
          const row = prev[pin];
          if (row?.mode !== "input") return prev;
          return {
            ...prev,
            [pin]: {
              ...row,
              value,
              history: appendBoundedGpioSample(row.history, value, SAMPLE_HISTORY),
            },
          };
        });
      } catch (e) {
        if (!valid()) return;
        patch(pin, { value: null, history: [] });
        throw new Error(`${pin} read failed. ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [patch],
  );

  // Membership lives separately from readings. A changing level must never
  // re-arm this interval. Skip missed ticks rather than queueing extra reads.
  useEffect(() => {
    if (!playing || !channels?.length || busy) return;
    let cancelled = false;
    const valid = () => !cancelled && active() && !locked.current && !document.hidden;
    const tick = () => {
      if (!valid() || reading.current) return;
      reading.current = (async () => {
        for (const pin of channels) {
          if (!valid()) return;
          await sample(pin, valid);
        }
      })()
        .catch((e) => {
          if (valid()) {
            setPlaying(false);
            setError(e.message);
          }
        })
        .finally(() => {
          reading.current = null;
        });
    };
    tick();
    const id = window.setInterval(tick, Math.max(minPollMs, pollMs));
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [active, playing, channels, busy, minPollMs, pollMs, sample]);

  function toggle(pin: GpioPinName) {
    if (busy || pins[pin]?.mode !== "input") return;
    const next = toggleChannel(watched, pin);
    if (!next.length) setPlaying(false);
    setChannels(next);
    if (!watched.includes(pin) && next.includes(pin)) {
      const value = pins[pin]?.value;
      patch(pin, { history: value == null ? [] : [value] });
    }
  }

  function setMode(pin: GpioPinName, mode: GpioMode) {
    return run(`Set ${pin} ${mode.toUpperCase()}`, async () => {
      await gpioSetMode(pin, mode);
      if (!active()) return;
      if (mode === "output") {
        const next = watched.filter((name) => name !== pin);
        setChannels(next);
        if (!next.length) setPlaying(false);
      }
      // Only a successful explicit output command supplies a known drive level.
      patch(pin, { mode, value: mode === "output" ? 0 : null, pull: null, history: [] });
      if (mode === "input") {
        try {
          await sample(pin, active);
        } catch (e) {
          if (active())
            setError(`${pin} switched to input. ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
  }

  function setPull(pin: GpioPinName, pull: GpioPull) {
    return run(`${pin} pull ${pull === "no" ? "none" : pull}`, async () => {
      await gpioSetPull(pin, pull);
      if (active()) patch(pin, { pull });
    });
  }

  function drive(pin: GpioPinName, level: 0 | 1 | "pulse") {
    return run(
      level === "pulse" ? `Pulse ${pin} 100 ms` : `${pin} OUTPUT ${level ? "HIGH" : "LOW"}`,
      async () => {
        try {
          if (level === "pulse") await gpioPulsePin(pin, 100);
          else await gpioWritePin(pin, level);
          if (active()) patch(pin, { value: level === "pulse" ? 0 : level });
        } catch (e) {
          if (active()) patch(pin, { value: null });
          throw e;
        }
      },
    );
  }

  function reset() {
    setPlaying(false);
    return run("Reset all pins", async () => {
      setChannels([]);
      setPins({});
      for (const pin of RPC_GPIO_PINS) {
        if (!active()) return;
        await gpioSetMode(pin, "input");
        if (!active()) return;
        await gpioSetPull(pin, "no");
      }
      if (active()) await snapshot(true);
    });
  }

  function read(names: GpioPinName[]) {
    return run("Read " + names.join(", "), async () => {
      for (const name of names) {
        if (!active()) return;
        if (pins[name]?.mode === "input") await sample(name, active);
      }
    });
  }

  function toggleOtg() {
    if (otg === null) return;
    return run(`OTG +5V ${otg ? "OFF" : "ON"}`, async () => {
      try {
        await gpioSetOtg(!otg);
        if (active()) setOtg(!otg);
      } catch (e) {
        if (active()) setOtg(null);
        throw e;
      }
    });
  }

  return {
    pins,
    otg,
    watched,
    playing: playing && watched.length > 0,
    busy,
    error,
    log,
    minPollMs,
    pollMs,
    setPollMs,
    refresh,
    reset,
    toggleOtg,
    setMode,
    setPull,
    drive,
    toggle,
    read,
    play: () => {
      setError(null);
      setPlaying(!playing);
    },
  };
}

export type Bench = ReturnType<typeof useGpioBench>;
