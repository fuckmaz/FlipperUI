// GPIO types — mirror the Rust serialization of the GPIO commands in
// commands/gpio.rs. The 8 user-controllable RPC pins use the same names the
// Flipper proto enum exposes (PC0, PC1, PC3, PB2, PB3, PA4, PA6, PA7).

/** Pin direction. Backed by the `GpioPinMode` proto enum on the device. */
export type GpioMode = "input" | "output";

/** Mode observed without changing the pin. `other` means the pin is currently
 * in an alternate/analog firmware mode that the GPIO RPC API cannot describe. */
export type GpioObservedMode = GpioMode | "other";

/** Internal pull resistor configuration for an input pin. Frontend-only state —
 * firmware does not expose `GetInputPull`, so we track the last value we set. */
export type GpioPull = "no" | "up" | "down";

/** The 8 user-controllable GPIO pins exposed via RPC. */
export type GpioPinName = "PC0" | "PC1" | "PC3" | "PB2" | "PB3" | "PA4" | "PA6" | "PA7";

/** All 8 RPC pin names as a runtime array, in proto enum order. */
export const RPC_GPIO_PINS: readonly GpioPinName[] = [
  "PC0",
  "PC1",
  "PC3",
  "PB2",
  "PB3",
  "PA4",
  "PA6",
  "PA7",
] as const;

/** Per-pin state from `gpio_snapshot()`. Output and alternate-mode pins have
 * no readable level because the firmware only permits reads in INPUT mode. */
export interface GpioPinState {
  pin: GpioPinName;
  mode: GpioObservedMode;
  value: 0 | 1 | null;
}

/** Full snapshot returned by `gpio_snapshot()`. */
export interface GpioSnapshot {
  pins: GpioPinState[];
  otg: boolean;
}

// Top view, infrared window on the left. Printed labels differ from RPC names.
// https://docs.flipper.net/zero/gpio-and-modules
export type HeaderPin = {
  number: number;
  label: string;
  role: string;
} & (
  | { kind: "gpio"; name: GpioPinName }
  | { kind: "power" | "ground" | "debug" | "uart" | "1wire"; name: string }
);

export const HEADER_PINS: readonly HeaderPin[] = [
  { number: 1, label: "5V", name: "5V", kind: "power", role: "OTG power" },
  { number: 2, label: "A7", name: "PA7", kind: "gpio", role: "SPI1 MOSI" },
  { number: 3, label: "A6", name: "PA6", kind: "gpio", role: "SPI1 MISO" },
  { number: 4, label: "A4", name: "PA4", kind: "gpio", role: "SPI1 CS" },
  { number: 5, label: "B3", name: "PB3", kind: "gpio", role: "SPI1 SCK" },
  { number: 6, label: "B2", name: "PB2", kind: "gpio", role: "GPIO · alternate SPI1 CS" },
  { number: 7, label: "C3", name: "PC3", kind: "gpio", role: "General purpose" },
  { number: 8, label: "GND", name: "GND", kind: "ground", role: "Common ground" },
  { number: 9, label: "3V3", name: "3V3", kind: "power", role: "3.3 V rail" },
  { number: 10, label: "SWC", name: "PA14", kind: "debug", role: "SWD clock" },
  { number: 11, label: "GND", name: "GND", kind: "ground", role: "Common ground" },
  { number: 12, label: "SIO", name: "PA13", kind: "debug", role: "SWD data" },
  { number: 13, label: "TX", name: "PB6", kind: "uart", role: "USART1 TX" },
  { number: 14, label: "RX", name: "PB7", kind: "uart", role: "USART1 RX" },
  { number: 15, label: "C1", name: "PC1", kind: "gpio", role: "LPUART1 TX" },
  { number: 16, label: "C0", name: "PC0", kind: "gpio", role: "LPUART1 RX" },
  { number: 17, label: "1W", name: "PB14", kind: "1wire", role: "1-Wire data" },
  { number: 18, label: "GND", name: "GND", kind: "ground", role: "Common ground" },
];
