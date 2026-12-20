import type { GpioPinName, GpioPinState, GpioPull } from "../../types/gpio";
import type { GpioSample } from "./gpioHistory";

export const LOG_LIMIT = 40;
export const SAMPLE_HISTORY = 50;
export const CHANNELS = 3;
export type PinState = GpioPinState & {
  // Firmware cannot report the pull configuration. Only display acknowledged changes.
  pull: GpioPull | null;
  history: GpioSample[];
};
export type PinMap = Partial<Record<GpioPinName, PinState>>;

// Two banks on the same 26.6-unit pitch, with six empty positions between banks.
export function socketCenter(number: number) {
  return 210 + (number - 1 + (number > 8 ? 6 : 0)) * 26.6;
}

export function toggleChannel(watched: GpioPinName[], pin: GpioPinName) {
  if (watched.includes(pin)) return watched.filter((name) => name !== pin);
  return watched.length < CHANNELS ? [...watched, pin] : watched;
}

export function inputChannels(pins: PinMap, previous: GpioPinName[] | null) {
  const preferred: GpioPinName[] = previous ?? ["PA7", "PB3", "PC1"];
  return preferred.filter((pin) => pins[pin]?.mode === "input");
}
